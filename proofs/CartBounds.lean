import Std

/-!
Integer-cent pruning for `solver/src/residual.rs`, `solver/src/allocate.rs` and,
at the end, `solver/src/orders.rs` and `solver/src/mip.rs`. A branch has already chosen
its shops and shipping tiers. Stock is expanded into individual copies, so a
sublist enforces both integrality and availability. A repeated card ID in the
demand list represents another required copy. Credits can be any signed
integers, in `scale` ticks per cent; they need not be optimal LP duals.
-/
namespace CartBounds

private def total (f : α → Int) : List α → Int
  | [] => 0
  | x :: xs => f x + total f xs

private theorem total_append (f : α → Int) (xs ys : List α) :
    total f (xs ++ ys) = total f xs + total f ys := by
  induction xs with
  | nil => simp [total]
  | cons x xs ih => simp [total, ih, Int.add_assoc]

private theorem total_perm (f : α → Int) {xs ys : List α} (h : xs.Perm ys) :
    total f xs = total f ys := by
  induction h with
  | nil => rfl
  | cons x _ ih => rw [total, total, ih]
  | swap x y xs => simp only [total]; omega
  | trans _ _ ih₁ ih₂ => exact ih₁.trans ih₂

structure Copy where
  card : Nat
  price : Nat

structure Shop where
  fee : Nat
  target : Nat
  forced : List Copy
  stock : List Copy

def spend : List Copy → Nat
  | [] => 0
  | x :: xs => x.price + spend xs

def reduced (scale : Int) (v : Nat → Int) (x : Copy) : Int := scale * x.price - v x.card

private theorem balance (scale : Int) (v : Nat → Int) (xs : List Copy) :
    total (reduced scale v) xs + total v (xs.map Copy.card) = scale * spend xs := by
  induction xs with
  | nil => simp [total, spend]
  | cons x xs ih =>
    simp only [total, reduced, spend, List.map_cons, Int.ofNat_add, Int.mul_add] at *
    omega

-- `none` means that even buying all available copies cannot reach the target.
def cheaper : Option Int → Option Int → Option Int
  | none, y => y
  | x, none => x
  | some a, some b => some (min a b)

def cover (scale : Int) (v : Nat → Int) : List Copy → Nat → Option Int
  | [], left => if left = 0 then some 0 else none
  | x :: xs, left =>
    let c := reduced scale v x
    let take := (cover scale v xs (left - x.price)).map (c + ·)
    if c ≤ 0 then take else cheaper (cover scale v xs left) take

private def Below (a : Option Int) (cost : Int) : Prop := ∃ b, a = some b ∧ b ≤ cost

private theorem cheaper_left {a : Option Int} {cost : Int} (b : Option Int) (h : Below a cost) :
    Below (cheaper a b) cost := by
  obtain ⟨x, rfl, hx⟩ := h
  cases b with
  | none => exact ⟨x, rfl, hx⟩
  | some y => exact ⟨_, rfl, Int.le_trans (Int.min_le_left x y) hx⟩

private theorem cheaper_right {b : Option Int} {cost : Int} (a : Option Int) (h : Below b cost) :
    Below (cheaper a b) cost := by
  obtain ⟨y, rfl, hy⟩ := h
  cases a with
  | none => exact ⟨y, rfl, hy⟩
  | some x => exact ⟨_, rfl, Int.le_trans (Int.min_le_right x y) hy⟩

-- Taking a profitable copy unconditionally is safe in the independent-shop
-- relaxation: it cannot make a lower spending threshold harder to reach.
theorem cover_lower (scale : Int) (v : Nat → Int) {picked stock : List Copy} {left : Nat}
    (sub : picked.Sublist stock) (enough : left ≤ spend picked) :
    Below (cover scale v stock left) (total (reduced scale v) picked) := by
  induction sub generalizing left with
  | slnil =>
    have : left = 0 := by simpa [spend] using enough
    subst left
    exact ⟨0, rfl, Int.le_refl _⟩
  | cons x sub ih =>
    rw [cover]
    split
    · obtain ⟨c, hc, le⟩ := ih (left := left - x.price) (by omega)
      rw [hc]
      exact ⟨reduced scale v x + c, rfl, by omega⟩
    · exact cheaper_left _ (ih enough)
  | @cons₂ xs ys x sub ih =>
    rw [spend] at enough
    obtain ⟨c, hc, le⟩ := ih (left := left - x.price) (by omega)
    have take : Below ((cover scale v ys (left - x.price)).map (reduced scale v x + ·))
        (total (reduced scale v) (x :: xs)) := by
      rw [hc, total]
      exact ⟨reduced scale v x + c, rfl, by omega⟩
    rw [cover]
    split
    · exact take
    · exact cheaper_right _ take

-- Each shop has a fixed shipping fee and a minimum spend (zero for flat
-- shipping). Retaining a paid tier above its threshold only enlarges the
-- relaxation; the cheaper tier is explored as a separate branch.
inductive Buys : List Shop → List Nat → Nat → Prop where
  | nil : Buys [] [] 0
  | order {ss : List Shop} {cards : List Nat} {cost : Nat} (s : Shop) (picked : List Copy)
      (available : picked.Sublist s.stock)
      (eligible : s.target ≤ spend s.forced + spend picked)
      (tail : Buys ss cards cost) :
      Buys (s :: ss) (s.forced.map Copy.card ++ picked.map Copy.card ++ cards)
        (s.fee + spend s.forced + spend picked + cost)

def estimate (scale : Int) (v : Nat → Int) : List Shop → Option Int
  | [] => some 0
  | s :: ss => do
    let own ← cover scale v s.stock (s.target - spend s.forced)
    let rest ← estimate scale v ss
    return scale * s.fee + total (reduced scale v) s.forced + own + rest

theorem independent_shops_lower (scale : Int) (v : Nat → Int) {shops cards cost}
    (plan : Buys shops cards cost) :
    ∃ b, estimate scale v shops = some b ∧ b + total v cards ≤ scale * cost := by
  induction plan with
  | nil => exact ⟨0, rfl, by simp [total]⟩
  | order s picked available eligible tail ih =>
    obtain ⟨own, ho, lo⟩ := cover_lower scale v (left := s.target - spend s.forced) available (by omega)
    obtain ⟨rest, hr, lr⟩ := ih
    have hf := balance scale v s.forced
    have hp := balance scale v picked
    rw [estimate, ho, hr]
    refine ⟨_, rfl, ?_⟩
    simp only [total_append, Int.ofNat_add, Int.mul_add]
    omega

/-- A pruned branch contains no complete cart cheaper than the incumbent. -/
theorem prune_whole_copies {scale : Int} (positive : 0 < scale) (v : Nat → Int)
    (shops : List Shop) (demand : List Nat) (best : Int)
    (cut : match estimate scale v shops with
      | none => True
      | some b => b + total v demand > scale * (best - 1))
    {cards cost} (plan : Buys shops cards cost) (fulfilled : cards.Perm demand) :
    best ≤ (cost : Int) := by
  obtain ⟨b, eq, lower⟩ := independent_shops_lower scale v plan
  rw [eq] at cut
  rw [total_perm v fulfilled] at lower
  apply Classical.byContradiction
  intro cheaperPlan
  have h := Int.mul_le_mul_of_nonneg_left (show (cost : Int) ≤ best - 1 by omega)
    (show 0 ≤ scale by omega)
  exact (Int.not_lt.mpr (Int.le_trans lower h)) cut

/-- A threshold multiplier `a / scale` discounts each copy while charging
    `a * target` for opening a free-shipping order. -/
theorem threshold_lower (a scale target subtotal : Int) (nonnegative : 0 ≤ a)
    (eligible : target ≤ subtotal) :
    a * target + (scale - a) * subtotal ≤ scale * subtotal := by
  rw [Int.sub_mul]
  have := Int.mul_le_mul_of_nonneg_left eligible nonnegative
  omega

/-- If moving just one whole copy from the minimizing bound costs more
    than the gap, every improving integer solution stays at that bound.
    `rest` is the lower bound for everything except this column. -/
theorem fix_quantity (rest rc lo hi x cap : Int) (within : lo ≤ x ∧ x ≤ hi)
    (fits : rest + rc * x ≤ cap)
    (gap : cap < rest + min (rc * lo) (rc * hi) + rc.natAbs) :
    x = if rc < 0 then hi else lo := by
  have left := Int.min_le_left (rc * lo) (rc * hi)
  have right := Int.min_le_right (rc * lo) (rc * hi)
  split
  · rename_i neg
    by_cases eq : x = hi
    · exact eq
    have h := Int.mul_le_mul_of_nonpos_left (show rc ≤ 0 by omega) (show x ≤ hi - 1 by omega)
    rw [Int.mul_sub, Int.mul_one] at h
    omega
  · rename_i nonneg
    by_cases eq : x = lo
    · exact eq
    have h := Int.mul_le_mul_of_nonneg_left (show lo + 1 ≤ x by omega) (show 0 ≤ rc by omega)
    rw [Int.mul_add, Int.mul_one] at h
    omega

-- An undecided shop may take every profitable discount, even if some of
-- those copies will be bought from another shop instead.
structure Offer where
  weight : Int
  credit : Int

def discount (x : Offer) := min 0 (x.weight - x.credit)
def futurePrice (x : Offer) := max x.weight x.credit

theorem future_shop_lower (charge : Int) {chosen stock : List Offer}
    (avail : chosen.Sublist stock) :
    min 0 (charge + total discount stock) + total futurePrice chosen ≤
      charge + total Offer.weight chosen := by
  have aux : total discount stock + total futurePrice chosen ≤ total Offer.weight chosen := by
    induction avail with
    | slnil => simp [total]
    | cons x _ ih =>
      have : discount x ≤ 0 := Int.min_le_left _ _
      rw [total]
      omega
    | cons₂ x _ ih =>
      rw [total, total, total]
      simp only [discount, futurePrice, Int.min_def, Int.max_def]
      split <;> split <;> omega
  have := Int.min_le_right 0 (charge + total discount stock)
  omega

private theorem cheapest_prefix {bought prices : List Int} (sub : bought.Sublist prices)
    (sorted : prices.Pairwise (· ≤ ·)) :
    total id (prices.take bought.length) ≤ total id bought := by
  induction sub with
  | slnil => exact Int.le_refl _
  | @cons xs ys x sub ih =>
    obtain ⟨first, rest⟩ := List.pairwise_cons.mp sorted
    have h := ih rest
    cases xs with
    | nil => simp [total]
    | cons y xs =>
      have len : xs.length < ys.length := sub.length_le
      have le := first _ (List.getElem_mem len)
      rw [List.length_cons, List.take_succ_cons, total]
      rw [List.length_cons, List.take_succ_eq_append_getElem len, total_append] at h
      simp only [total, id_eq] at *
      omega
  | cons₂ x sub ih =>
    have h := ih (List.pairwise_cons.mp sorted).2
    rw [List.length_cons, List.take_succ_cons, total, total]
    omega

private theorem paired_min (a b : List Int) (k : Nat) (len : a.length = b.length) :
    total id (List.zipWith min a b) ≤ total id (a.take k) + total id (b.drop k) := by
  induction a generalizing b k with
  | nil =>
    have hb := List.eq_nil_of_length_eq_zero len.symm
    subst b
    simp [total]
  | cons x xs ih =>
    cases b with
    | nil => simp at len
    | cons y ys =>
      simp only [List.length_cons, Nat.succ.injEq] at len
      rw [List.zipWith_cons_cons, total]
      cases k with
      | zero =>
        have h := ih ys 0 len
        have le := Int.min_le_right x y
        simp only [List.take_zero, List.drop_zero, total, id_eq] at *
        omega
      | succ k =>
        have h := ih ys k len
        have le := Int.min_le_left x y
        simp only [List.take_succ_cons, List.drop_succ_cons, total, id_eq]
        omega

/-- For a demand of q, compare the q cheapest current offers in ascending
    order against the q cheapest future offers in reverse order. The bound
    holds for every possible split of the purchases between those lists. -/
theorem merge_lower {a b xs ys : List Int} (q : Nat) (count : xs.length + ys.length = q)
    (asort : a.Pairwise (· ≤ ·)) (bsort : b.Pairwise (· ≤ ·))
    (ax : xs.Sublist a) (byy : ys.Sublist b) (ha : q ≤ a.length) (hb : q ≤ b.length) :
    total id (List.zipWith min (a.take q) (b.take q).reverse) ≤ total id xs + total id ys := by
  have la : (a.take q).length = q := by rw [List.length_take, Nat.min_eq_left ha]
  have lb : (b.take q).length = q := by rw [List.length_take, Nat.min_eq_left hb]
  have h := paired_min (a.take q) (b.take q).reverse xs.length (by rw [List.length_reverse, la, lb])
  rw [List.take_take, Nat.min_eq_left (by omega), List.drop_reverse, lb,
    show q - xs.length = ys.length by omega, List.take_take, Nat.min_eq_left (by omega),
    total_perm id (List.reverse_perm _)] at h
  have hx := cheapest_prefix ax asort
  have hy := cheapest_prefix byy bsort
  omega

/-- One shop's part in a plan: `low` bounds from below what the shop adds to
    any plan, and `adds` is what it adds to this one, both as reduced costs. -/
structure Part where
  low : Int
  adds : Int

private theorem parts_lower {parts : List Part} (sound : ∀ x ∈ parts, x.low ≤ x.adds) :
    total Part.low parts ≤ total Part.adds parts := by
  induction parts with
  | nil => exact Int.le_refl _
  | cons x xs ih =>
    have h := sound x (by simp)
    have t := ih (fun y hy => sound y (by simp [hy]))
    simp only [total]
    omega

/-- `orders::within`: an order that lifts the floor past `cap` when it replaces
    its own shop's bound is in no plan of at most `cap`. `before` and `after`
    are the plan's other shops; `credit` is what the credits pay for the demand. -/
theorem order_excluded (credit cap : Int) (before after : List Part) (own : Part)
    (sound : ∀ x ∈ before ++ after, x.low ≤ x.adds)
    (past : credit + total Part.low (before ++ own :: after) + (own.adds - own.low) > cap) :
    credit + total Part.adds (before ++ own :: after) > cap := by
  have h := parts_lower sound
  simp only [total_append, total] at *
  omega

/-- `package`: at most `limit` shops ship. Charging every shop `fee` and
    crediting `limit` of them back still bounds the shops that do. -/
theorem limit_lower (fee : Int) (limit : Nat) (nonnegative : 0 ≤ fee)
    {used shops : List Int} (avail : used.Sublist shops) (few : used.length ≤ limit) :
    total (fun x => min 0 (x + fee)) shops - fee * limit ≤ total id used := by
  have aux : total (fun x => min 0 (x + fee)) shops ≤ total id used + fee * used.length := by
    clear few
    induction avail with
    | slnil => simp [total]
    | cons x _ ih =>
      have := Int.min_le_left 0 (x + fee)
      simp only [total]
      omega
    | cons₂ x _ ih =>
      have := Int.min_le_right 0 (x + fee)
      simp only [total, id_eq, List.length_cons, Int.natCast_add, Int.mul_add] at *
      omega
  have := Int.mul_le_mul_of_nonneg_left (Int.ofNat_le.mpr few) nonnegative
  omega

/-- A step of `mip::close`. Its model holds every plan of at most `top` cents
    (`complete`), only real plans (`real`), and a stand-in costing `top + 1`.
    If the cheapest choice is a plan, it is optimal; if it is the stand-in, no
    plan costs less than `top + 1`. -/
theorem step_sound (plan model : Int → Prop) (top cheapest : Int)
    (complete : ∀ c, plan c → c ≤ top → model c) (real : ∀ c, model c → plan c)
    (chosen : model cheapest ∨ cheapest = top + 1)
    (least : ∀ c, model c → cheapest ≤ c) (standIn : cheapest ≤ top + 1) :
    (cheapest ≤ top → plan cheapest ∧ ∀ c, plan c → cheapest ≤ c) ∧
      (cheapest = top + 1 → ∀ c, plan c → top + 1 ≤ c) := by
  have bound : ∀ c, plan c → cheapest ≤ c := by
    intro c hc
    by_cases h : c ≤ top
    · exact least c (complete c hc h)
    · omega
  refine ⟨fun h => ⟨?_, bound⟩, fun h c hc => h ▸ bound c hc⟩
  rcases chosen with hm | he
  · exact real _ hm
  · omega

end CartBounds
