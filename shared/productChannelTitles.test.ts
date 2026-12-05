import { describe, expect, it } from "vitest";
import { changedChannelLabel, resolveChannelLabelsOnUpdate, titleForChannel } from "./productChannelTitles";

describe("titleForChannel", () => {
  const product = {
    name: "الاسم القديم",
    internalName: "اسم داخلي",
    storeTitle: "عنوان المتجر",
    seoTitle: "عنوان SEO",
    shortTitle: "اسم مختصر",
    posLabel: "اسم POS",
    invoiceLabel: "اسم الفاتورة",
  };

  it("uses the channel-specific title when available", () => {
    expect(titleForChannel(product, "store")).toBe("عنوان المتجر");
    expect(titleForChannel(product, "seo")).toBe("عنوان SEO");
    expect(titleForChannel(product, "card")).toBe("اسم مختصر");
    expect(titleForChannel(product, "pos")).toBe("اسم POS");
    expect(titleForChannel(product, "invoice")).toBe("اسم الفاتورة");
    expect(titleForChannel(product, "internal")).toBe("اسم داخلي");
  });

  it("falls back safely for products not yet migrated", () => {
    const legacy = { name: "اسم قديم" };
    expect(titleForChannel(legacy, "store")).toBe("اسم قديم");
    expect(titleForChannel(legacy, "pos")).toBe("اسم قديم");
    expect(titleForChannel(legacy, "invoice")).toBe("اسم قديم");
  });

  it("ignores blank channel values and trims valid values", () => {
    expect(
      titleForChannel(
        { name: "قديم", storeTitle: "   ", shortTitle: "  مختصر  " },
        "store",
      ),
    ).toBe("قديم");
    expect(
      titleForChannel(
        { name: "قديم", storeTitle: "   ", shortTitle: "  مختصر  " },
        "card",
      ),
    ).toBe("مختصر");
  });
});

// ٥/١٢/٢٦: نماذج التعديل تُعيد إرسال العناوين المخفيّة كما حُمّلت ⇒ كانت إعادة التسمية لا تصل
// posLabel/invoiceLabel (الكاشير يعرض «طباعة فلكس خرائط glossy…» والبحث يطابق «طباعة خرائط ورق صور…»).
describe("resolveChannelLabelsOnUpdate — round-tripped labels", () => {
  const oldName = "طباعة فلكس خرائط glossy كيج 140 غرام 120 سم";
  const newName = "طباعة خرائط ورق صور  120 سم";
  const mirrored = { name: oldName, posLabel: oldName, invoiceLabel: oldName, storeTitle: oldName, shortTitle: null };

  it("rename with labels sent back unchanged ⇒ labels follow the new name", () => {
    const r = resolveChannelLabelsOnUpdate(
      { name: newName, posLabel: oldName, invoiceLabel: ` ${oldName} `, storeTitle: oldName, shortTitle: null },
      mirrored,
    );
    expect(r.posLabel).toBe(newName);
    expect(r.invoiceLabel).toBe(newName);
    expect(r.storeTitle).toBe(newName);
    expect(r.patch).toEqual({ posLabel: newName, invoiceLabel: newName, storeTitle: newName });
    // empty stays empty: titleForChannel already falls back to name
    expect(r.shortTitle).toBeNull();
    expect(titleForChannel({ name: r.name, posLabel: r.posLabel }, "pos")).toBe(newName.trim());
  });

  it("rename + genuinely edited label ⇒ the edited label is kept", () => {
    const r = resolveChannelLabelsOnUpdate({ name: newName, posLabel: "خرائط صور 120", invoiceLabel: oldName }, mirrored);
    expect(r.posLabel).toBe("خرائط صور 120");
    expect(r.invoiceLabel).toBe(newName);
  });

  it("rename + explicit clear of a stored label ⇒ cleared (null)", () => {
    const r = resolveChannelLabelsOnUpdate({ name: newName, posLabel: null }, mirrored);
    expect(r.posLabel).toBeNull();
    expect(r.patch.posLabel).toBeNull();
  });

  it("rename + empty label: explicit null stays null, omitted (undefined) follows the new name", () => {
    expect(resolveChannelLabelsOnUpdate({ name: newName, shortTitle: null }, mirrored).patch).not.toHaveProperty("shortTitle");
    // legacy API callers that omit the field: existing isAutoSynced(null) fills it
    const omitted = resolveChannelLabelsOnUpdate({ name: newName }, mirrored);
    expect(omitted.shortTitle).toBe(newName);
    expect(omitted.patch.shortTitle).toBe(newName);
  });

  it("Codex P2: empty posLabel/invoiceLabel inheriting a custom shortTitle survive a rename from the edit forms", () => {
    const existing = { name: oldName, posLabel: null, invoiceLabel: null, storeTitle: oldName, shortTitle: "خرائط فلكس" };
    const r = resolveChannelLabelsOnUpdate(
      {
        name: newName,
        posLabel: changedChannelLabel("", existing.posLabel),
        invoiceLabel: changedChannelLabel("", existing.invoiceLabel),
        storeTitle: changedChannelLabel(oldName, existing.storeTitle),
        shortTitle: changedChannelLabel("خرائط فلكس", existing.shortTitle),
      },
      existing,
    );
    expect(r.patch).toEqual({ storeTitle: newName });
    expect(titleForChannel({ name: r.name, posLabel: r.posLabel, shortTitle: r.shortTitle }, "pos")).toBe("خرائط فلكس");
    expect(titleForChannel({ name: r.name, invoiceLabel: r.invoiceLabel, shortTitle: r.shortTitle }, "invoice")).toBe("خرائط فلكس");
  });

  it("rename with a custom label (never equal to the old name) sent back ⇒ custom label kept", () => {
    const existing = { name: oldName, posLabel: "خرائط فلكس", invoiceLabel: "فاتورة: خرائط", storeTitle: oldName, shortTitle: "فلكس" };
    const r = resolveChannelLabelsOnUpdate(
      { name: newName, posLabel: "خرائط فلكس", invoiceLabel: "فاتورة: خرائط", storeTitle: oldName, shortTitle: "فلكس" },
      existing,
    );
    expect(r.posLabel).toBe("خرائط فلكس");
    expect(r.invoiceLabel).toBe("فاتورة: خرائط");
    expect(r.shortTitle).toBe("فلكس");
    expect(r.storeTitle).toBe(newName);
    expect(r.patch).toEqual({ storeTitle: newName });
  });

  it("no rename + labels sent back ⇒ nothing changes", () => {
    const existing = { name: oldName, posLabel: "خرائط فلكس", invoiceLabel: oldName, storeTitle: null, shortTitle: null };
    const r = resolveChannelLabelsOnUpdate(
      { name: oldName, posLabel: "خرائط فلكس", invoiceLabel: oldName, storeTitle: null, shortTitle: null },
      existing,
    );
    expect(r.isNameUpdated).toBe(false);
    expect(r.patch).toEqual({});
    expect(r.posLabel).toBe("خرائط فلكس");
    expect(r.invoiceLabel).toBe(oldName);
  });

  it("no rename + edited label ⇒ only that label is patched", () => {
    const r = resolveChannelLabelsOnUpdate({ name: oldName, posLabel: "جديد", invoiceLabel: oldName }, mirrored);
    expect(r.patch).toEqual({ posLabel: "جديد" });
  });
});

describe("changedChannelLabel", () => {
  it("unchanged non-empty ⇒ undefined; unchanged empty ⇒ null; changed ⇒ trimmed; cleared ⇒ null", () => {
    expect(changedChannelLabel("اسم ", "اسم")).toBeUndefined();
    // unchanged empty ⇒ explicit null (server keeps it empty)
    expect(changedChannelLabel("", null)).toBeNull();
    expect(changedChannelLabel("  ", undefined)).toBeNull();
    expect(changedChannelLabel(" جديد ", "قديم")).toBe("جديد");
    expect(changedChannelLabel("", "قديم")).toBeNull();
    expect(changedChannelLabel("جديد", null)).toBe("جديد");
  });
});
