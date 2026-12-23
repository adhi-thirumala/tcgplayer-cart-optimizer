/**
 * Shared memory of a solver team (see `solver/src/host.rs` and `team.rs`).
 * The leader worker runs the whole solve; followers help with the jobs it
 * publishes: a heuristic round and large residual trees. Each member has its
 * own WebAssembly instance and memory; only this buffer is shared, through
 * the `host` imports below. Followers join a job late or not at all: the
 * leader closes a job once its items are done, then waits only for the
 * followers inside it. Waiting uses `Atomics.wait`, so every member must run
 * in a worker.
 */

// Int32 fields of the header, grouped across 64-byte cache lines to avoid
// false sharing between read-mostly broadcasts, queue counters, and the lock.
// Line 0 (bytes 0..63): read-mostly incumbent and broadcast metadata.
const BEST = 0;
/** Four times the number of posts, plus the kind of the last one: one word, read in one load. */
const NEWS = 1;
const JOB = 2;
const MARKET = 3;
const FOLLOWERS = 4;
/** Int32 words of the job region; the market region takes the rest. */
const JOB_WORDS = 5;
// Line 1 (bytes 64..127): job lifecycle counters.
/** Followers inside the current job. */
const INSIDE = 16;
const COMPLETE = 17;
// Line 2 (bytes 128..191): work-stealing visibility counters.
/** Items queued or being worked on. */
const ACTIVE = 32;
const QUEUED = 33;
const IDLE = 34;
/** Bumped when an item is queued and when the last one settles. */
const VERSION = 35;
// Line 3 (bytes 192..255): queue spinlock and cursor indices.
const LOCK = 48;
const HEAD = 49;
const TAIL = 50;
const HEADER_BYTES = 256;

const NEWS_MARKET = 0;
const NEWS_JOB = 1;
const NEWS_STOP = 2;
const NEWS_CLOSED = 3;

/** Jobs often follow each other within microseconds: spin this long before sleeping. */
const SPIN_MS = 0.2;

// A queued item: path length, one digit per seller, the tree's seller count,
// the words of a split leaf's part (u16), then an i64 multiplier per seller
// and the part. Trees have at most 96 sellers (residual.rs MAX_SELLERS), parts
// at most host.rs PART words.
const SELLERS = 96;
const PART = 1536;
const COUNT_AT = 100;
const PART_WORDS_AT = 102;
const SLOPES_AT = 104;
const PART_AT = SLOPES_AT + 8 * SELLERS;
const SLOT_BYTES = PART_AT + 4 * PART;
/** Seeds stay below 3 * 4 * team size; a full queue refuses further items. */
const SLOTS = 256;
/** Queue positions start here, so parts can go in front of the first item. */
const BASE = SLOTS << 16;
/** The largest team the queue holds. */
export const MAX_TEAM = 16;

/** Shared memory for a team of `followers + 1` members solving the packed `words`.
 * When `reuse` is provided from a cleanly completed prior solve and is large
 * enough, resets only the header to avoid OS page faults and TLB shootdowns. */
export function createTeam(
  words: Int32Array,
  followers: number,
  start: number,
  reuse?: SharedArrayBuffer | null,
): SharedArrayBuffer {
  const [reqs = 0, sellers = 0, , rows = 0] = words;
  // A prepared market keeps a subset of the packed shops, groups and rows; these
  // bound the encodings in team.rs (1 word per market field, 2 words per job field).
  const job = 12 + 2 * reqs + 8 * sellers;
  const market = 3 + reqs + 4 * sellers + 5 * rows;
  const bytes = HEADER_BYTES + SLOTS * SLOT_BYTES + 4 * (job + market);
  const reused = reuse != null && reuse.byteLength >= bytes;
  const buffer = reused ? reuse : new SharedArrayBuffer(bytes);
  const header = new Int32Array(buffer, 0, HEADER_BYTES / 4);
  if (reused) header.fill(0);
  header[BEST] = start >= 0 ? start : 0x7fffffff;
  header[FOLLOWERS] = followers;
  header[JOB_WORDS] = job;
  return buffer;
}

/** One member's view of the team: the `host` imports that touch shared memory. */
export class Crew {
  private readonly header: Int32Array;
  private readonly queue: Uint8Array;
  /** The queue's u16 fields. */
  private readonly slots: DataView;
  private readonly job: Int32Array;
  private readonly market: Int32Array;
  /** This member's WebAssembly memory, which may grow between calls. */
  private readonly memory: () => ArrayBuffer;
  private memBuf: ArrayBuffer | null = null;
  private memU8!: Uint8Array;
  private memI32!: Int32Array;
  /** The last news this follower took. */
  private seen = 0;

  constructor(buffer: SharedArrayBuffer, memory: () => ArrayBuffer) {
    this.memory = memory;
    this.header = new Int32Array(buffer, 0, HEADER_BYTES / 4);
    this.queue = new Uint8Array(buffer, HEADER_BYTES, SLOTS * SLOT_BYTES);
    this.slots = new DataView(buffer, HEADER_BYTES, SLOTS * SLOT_BYTES);
    const job = HEADER_BYTES + SLOTS * SLOT_BYTES;
    this.job = new Int32Array(buffer, job, this.header[JOB_WORDS]);
    this.market = new Int32Array(buffer, job + this.job.byteLength);
  }

  private u8(): Uint8Array {
    const buf = this.memory();
    if (buf !== this.memBuf) {
      this.memBuf = buf;
      this.memU8 = new Uint8Array(buf);
      this.memI32 = new Int32Array(buf);
    }
    return this.memU8;
  }

  private i32(): Int32Array {
    const buf = this.memory();
    if (buf !== this.memBuf) {
      this.memBuf = buf;
      this.memU8 = new Uint8Array(buf);
      this.memI32 = new Int32Array(buf);
    }
    return this.memI32;
  }

  get followers() {
    return this.header[FOLLOWERS]!;
  }

  best() {
    return Atomics.load(this.header, BEST);
  }

  /** Lowers the team's incumbent; true if `cost` beat it. */
  improve(cost: number) {
    let current = Atomics.load(this.header, BEST);
    while (cost < current) {
      const seen = Atomics.compareExchange(this.header, BEST, current, cost);
      if (seen === current) return true;
      current = seen;
    }
    return false;
  }

  /** Wait until header field `field` no longer holds `value`. */
  private await(field: number, value: number) {
    const until = performance.now() + SPIN_MS;
    while (Atomics.load(this.header, field) === value) {
      if (performance.now() > until) {
        Atomics.wait(this.header, field, value);
        return;
      }
    }
  }

  /** Only the leader posts. */
  private post(news: number) {
    Atomics.store(this.header, NEWS, ((Atomics.load(this.header, NEWS) >> 2) + 1) * 4 + news);
    Atomics.notify(this.header, NEWS);
  }

  introduce(ptr: number, len: number) {
    const off = ptr >>> 2;
    this.market.set(this.i32().subarray(off, off + len));
    Atomics.store(this.header, MARKET, len);
    this.post(NEWS_MARKET);
  }

  marketLength() {
    return Atomics.load(this.header, MARKET);
  }

  readMarket(ptr: number) {
    const len = Atomics.load(this.header, MARKET);
    this.i32().set(this.market.subarray(0, len), ptr >>> 2);
  }

  /** Leader: the previous job is closed with nobody inside, so nobody touches the queue. */
  publish(ptr: number, len: number, paths: number, size: number, slopes: number, sellers: number) {
    const off = ptr >>> 2;
    this.job.set(this.i32().subarray(off, off + len));
    Atomics.store(this.header, JOB, len);
    const mem = this.u8();
    const digits = mem.subarray(paths, paths + size);
    const multipliers = sellers > 0 ? mem.subarray(slopes, slopes + 8 * sellers) : null;
    let count = 0;
    for (let at = 0; at < size; at += 1 + digits[at]!) {
      if (count === SLOTS) throw new Error('The solver team queue overflowed.');
      this.write(BASE + count++, digits.subarray(at + 1, at + 1 + digits[at]!), multipliers, null);
    }
    this.header[HEAD] = BASE;
    this.header[TAIL] = BASE + count;
    Atomics.store(this.header, QUEUED, count);
    Atomics.store(this.header, ACTIVE, count);
    Atomics.store(this.header, IDLE, 0);
    Atomics.store(this.header, COMPLETE, 1);
    this.post(NEWS_JOB);
  }

  /** Leader, once every item is settled: close the job and wait for the
   * followers inside to leave. 1 if every item was settled as done. */
  join() {
    this.post(NEWS_CLOSED);
    for (let inside = Atomics.load(this.header, INSIDE); inside > 0; inside = Atomics.load(this.header, INSIDE)) {
      this.await(INSIDE, inside);
    }
    return Atomics.load(this.header, COMPLETE);
  }

  /** Leader, after its solve: release the followers. */
  stop() {
    this.post(NEWS_STOP);
  }

  /** Follower: wait for news; -1 to stop, 0 for the market, else the length
   * of a job it is now inside. A market may be missed when a job follows at
   * once, and a job when it closes first. */
  next() {
    for (;;) {
      const news = Atomics.load(this.header, NEWS);
      if (news === this.seen) {
        this.await(NEWS, news);
        continue;
      }
      this.seen = news;
      switch (news % 4) {
        case NEWS_STOP:
          return -1;
        case NEWS_MARKET:
          return 0;
        case NEWS_JOB:
          // Counted before checking: either the leader sees this follower
          // inside, or this follower sees the job closed.
          Atomics.add(this.header, INSIDE, 1);
          if (Atomics.load(this.header, NEWS) === news) return Atomics.load(this.header, JOB);
          this.finish();
      }
    }
  }

  fetch(ptr: number) {
    const len = Atomics.load(this.header, JOB);
    this.i32().set(this.job.subarray(0, len), ptr >>> 2);
  }

  /** Follower: leave the job. */
  finish() {
    if (Atomics.sub(this.header, INSIDE, 1) === 1) Atomics.notify(this.header, INSIDE);
  }

  starving() {
    return Number(Atomics.load(this.header, IDLE) > Atomics.load(this.header, QUEUED));
  }

  /** Test-and-test-and-set spinlock to keep contending cores in shared read state. */
  private lock() {
    while (Atomics.load(this.header, LOCK) !== 0 || Atomics.compareExchange(this.header, LOCK, 0, 1) !== 0);
  }

  private unlock() {
    Atomics.store(this.header, LOCK, 0);
  }

  /** Write an item at queue position `position`. */
  private write(position: number, path: Uint8Array, slopes: Uint8Array | null, part: Uint8Array | null) {
    const at = (position % SLOTS) * SLOT_BYTES;
    this.queue[at] = path.length;
    if (path.length > 0) this.queue.set(path, at + 1);
    this.queue[at + COUNT_AT] = slopes ? slopes.length / 8 : 0;
    this.slots.setUint16(at + PART_WORDS_AT, part ? part.length / 4 : 0, true);
    if (slopes && slopes.length > 0) this.queue.set(slopes, at + SLOPES_AT);
    if (part && part.length > 0) this.queue.set(part, at + PART_AT);
  }

  /** Queue an item, a part of a split leaf in front; 0 if the queue is full. */
  donate(path: number, len: number, slopes: number, sellers: number, part: number, size: number) {
    const mem = this.u8();
    this.lock();
    try {
      const head = this.header[HEAD]!;
      const tail = this.header[TAIL]!;
      if (tail - head >= SLOTS) return 0;
      // Counted before anyone can take it; the giver's own item keeps the job
      // from looking settled until then.
      Atomics.add(this.header, ACTIVE, 1);
      const position = size > 0 ? head - 1 : tail;
      this.write(
        position,
        mem.subarray(path, path + len),
        sellers > 0 ? mem.subarray(slopes, slopes + 8 * sellers) : null,
        size > 0 ? mem.subarray(part, part + 4 * size) : null,
      );
      this.header[size > 0 ? HEAD : TAIL] = size > 0 ? head - 1 : tail + 1;
      Atomics.add(this.header, QUEUED, 1);
    } finally {
      this.unlock();
    }
    Atomics.add(this.header, VERSION, 1);
    Atomics.notify(this.header, VERSION);
    return 1;
  }

  /** Wait for an item and copy it out: its path length, plus 256 times its
   * multipliers and 65536 times its part's words, or -1 once every item is settled. */
  steal(path: number, slopes: number, part: number) {
    for (;;) {
      // Read before looking: a settle or donation after this ends the wait below.
      const version = Atomics.load(this.header, VERSION);
      const len = this.take(path, slopes, part);
      if (len !== null) return len;
      this.await(VERSION, version);
      Atomics.sub(this.header, IDLE, 1);
    }
  }

  /** The next item, -1 if every item is settled, or null after joining the idle. */
  private take(path: number, slopes: number, part: number) {
    const mem = this.u8();
    this.lock();
    try {
      const head = this.header[HEAD]!;
      if (head < this.header[TAIL]!) {
        const at = (head % SLOTS) * SLOT_BYTES;
        const len = this.queue[at]!;
        const count = this.queue[at + COUNT_AT]!;
        const words = this.slots.getUint16(at + PART_WORDS_AT, true);
        if (len > 0) mem.set(this.queue.subarray(at + 1, at + 1 + len), path);
        if (count > 0) mem.set(this.queue.subarray(at + SLOPES_AT, at + SLOPES_AT + 8 * count), slopes);
        if (words > 0) mem.set(this.queue.subarray(at + PART_AT, at + PART_AT + 4 * words), part);
        this.header[HEAD] = head + 1;
        Atomics.sub(this.header, QUEUED, 1);
        return len + 256 * count + 65536 * words;
      }
      if (Atomics.load(this.header, ACTIVE) === 0) return -1;
      Atomics.add(this.header, IDLE, 1);
      return null;
    } finally {
      this.unlock();
    }
  }

  resolve(done: number) {
    if (!done) Atomics.store(this.header, COMPLETE, 0);
    if (Atomics.sub(this.header, ACTIVE, 1) === 1) {
      Atomics.add(this.header, VERSION, 1);
      Atomics.notify(this.header, VERSION);
    }
  }
}
