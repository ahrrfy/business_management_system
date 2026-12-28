/**
 * يطبق سمة الواجهة المحفوظة (light/dark/system) قبل أول رسم من شيفرة وحدة خارجية عادية،
 * بدلاً من وسم `<script>` مضمَّن ينتهك سياسة CSP (`script-src 'self'`).
 */
export function applyStoredThemeClass(storageKey = "theme"): void {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  try {
    const stored = window.localStorage.getItem(storageKey);
    const prefersDark =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches;
    const resolved =
      stored === "dark" || stored === "light"
        ? stored
        : prefersDark
          ? "dark"
          : "light";
    const root = document.documentElement;
    root.classList.remove("light", "dark");
    root.classList.add(resolved);
    root.style.colorScheme = resolved;
  } catch {
    // التخزين المحلي قد يكون مقيداً في بيئات العرض الخاصة.
  }
}
