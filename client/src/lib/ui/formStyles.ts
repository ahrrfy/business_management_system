// أنماط CSS موحّدة لعناصر النموذج الأصيلة (native form controls).
// كانت ~٩٠ شاشةً تُكرّر النصّ نفسه (`selectCls`) محلياً بانحرافات دقيقة:
// h-9 vs h-8 · px-3 vs px-2 · مع/بلا w-full · shadow-xs vs shadow-sm ⇒ تدرّجٌ بصريّ بلا حاكم.
// المصدر الواحد هنا يضمن الاتّساق ويسهّل تعديل المقاس/الحافّة مركزياً.
//
// الأخصّ يفوز: للـ<select> استعمل `AppSelect` من مكوّنات النموذج. هذه للحالات التي يبقى
// فيها العنصر أصيلاً (كأن يكون مضمّناً بشدّة في `<label>` أو تحتاج فتحاً طبيعياً لمنصّة).

/** حقل اختيار قياسيّ (h-9). العرض يتحدَّد من الأب (grid/flex). */
export const selectCls =
  "h-[var(--ui-control)] rounded-[var(--ui-radius-control)] border border-input bg-[var(--macos-well-bg,var(--card))] px-3 text-sm shadow-[var(--macos-well-shadow)] transition-[color,border-color,box-shadow] duration-150 focus-visible:outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))]";

/** حقل اختيار قياسيّ يملأ عرض الأب — للحقول داخل bocxs عمودية بلا شبكة. */
export const selectClsFull =
  "h-[var(--ui-control)] w-full rounded-[var(--ui-radius-control)] border border-input bg-[var(--macos-well-bg,var(--card))] px-3 text-sm shadow-[var(--macos-well-shadow)] transition-[color,border-color,box-shadow] duration-150 focus-visible:outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))]";

/** حقل اختيار مضغوط (h-8) — لصفوف الفلاتر داخل الجداول والقوائم. */
export const selectClsSm =
  "h-[var(--ui-control-sm)] rounded-[var(--ui-radius-control)] border border-input bg-[var(--macos-well-bg,var(--card))] px-2.5 text-sm shadow-[var(--macos-well-shadow)] transition-[color,border-color,box-shadow] duration-150 focus-visible:outline-none focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))]";
