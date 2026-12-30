import { Button } from "@/components/ui/button";
import { AppSelect } from "@/components/ui/AppSelect";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { IntlPhoneInput } from "@/components/form/IntlPhoneInput";
import {
  OperationPermissionMatrix,
  individualOperationOverrides,
} from "@/components/form/OperationPermissionMatrix";
import {
  buildOperationPolicyFromLegacy,
  applyLegacyIndividualOperationDenials,
  resolveOperationPolicy,
  type OperationPolicy,
} from "@shared/operationPermissions";
import type { OperationalCaps } from "@shared/atomicPermissions";
import { resolveOperationalCaps } from "@shared/atomicPermissions";
import {
  buildDefaultRoleOperationPolicy,
  dailyOperationPaths,
  hasRoleOperationPreset,
} from "@shared/roleOperationPresets";
import { OperationalCapsPanel } from "@/components/permissions/OperationalCapsPanel";
import { PermissionCardsMatrix } from "@/components/permissions/PermissionCardsMatrix";
import { LiveEffectiveMirrorPanel } from "@/components/permissions/LiveEffectiveMirrorPanel";
import { UserDirectPasswordCard } from "@/components/users/UserDirectPasswordCard";
import { UserEmployeeLinkField } from "@/components/users/UserEmployeeLinkField";
import { UserSecurityActionsGrid } from "@/components/users/UserSecurityActionsGrid";
import {
  cloneUserOperationPolicy,
  isSupervisoryApproverAccount,
} from "@shared/permissionCardsCatalog";
import { BarcodeDisplay } from "@/components/BarcodeDisplay";
import { PageHeader } from "@/components/PageHeader";
import { LoadingState } from "@/components/PageState";
import { USERNAME_POLICY_MSG, USERNAME_REGEX } from "@shared/const";
import { ACTION_LABELS } from "@shared/actionLabels";
import { confirm } from "@/lib/confirm";
import { trpc } from "@/lib/trpc";
import { useSaveShortcuts } from "@/hooks/useSaveShortcuts";
import { useUnsavedGuard, bypassUnsavedGuard } from "@/hooks/useUnsavedGuard";
import { AlertTriangle, Check, ShieldCheck, Zap } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useRoute, useSearch } from "wouter";
import { ROLE_LABEL, ROLE_OPTIONS } from "@/lib/roles";
import { EffectivePermissionsPanel } from "@/components/form/EffectivePermissionsPanel";
import {
  ROLES,
  ROLE_TEMPLATES,
  PERMISSION_MODULES,
  diffFromTemplate,
  diffFromPermissions,
  resolvePermissions,
  applyPermissionOverrides,
  type AccessLevel,
  type PermissionMap,
  type RoleKey,
} from "@/lib/permissionsModel";

/** يحوّل تاريخاً قادماً من الخادم (Date عبر superjson أو سلسلة) إلى yyyy-mm-dd لحقل type=date. */
function toDateInput(d: unknown): string {
  if (!d) return "";
  if (typeof d === "string") return d.slice(0, 10);
  try {
    return new Date(d as Date).toISOString().slice(0, 10);
  } catch {
    return "";
  }
}

/** يطابق شرط حفظ الحساب في الخادم: كل حساب غير إداري يجب أن يرتبط بفرع. */
function branchlessBreaksAccount(role: RoleKey): boolean {
  return role !== "admin";
}

export default function UserEdit() {
  const [, params] = useRoute<{ id: string }>("/users/:id/edit");
  const [, navigate] = useLocation();
  const utils = trpc.useUtils();
  const userId = Number(params?.id ?? 0);

  const me = trpc.auth.me.useQuery();
  const meIsOwner = !!(me.data as any)?.isOwner;
  const detail = trpc.users.get.useQuery({ userId }, { enabled: userId > 0 });
  const usage = trpc.users.usage.useQuery({ userId }, { enabled: userId > 0 });
  const branches = trpc.branches.list.useQuery();
  const rolesQ = trpc.roles.list.useQuery();
  const cloneUsersQ = trpc.users.list.useQuery({ limit: 200 }, { staleTime: 30_000 });
  const customRoles = rolesQ.data?.custom ?? [];

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [username, setUsername] = useState("");
  const [usernameError, setUsernameError] = useState("");
  const [usernameChecked, setUsernameChecked] = useState(false);
  // فحص توفّر البريد كان في شاشة الإضافة وحدها؛ فتعديلُ البريد إلى بريدٍ مأخوذ لا يُكتشف إلا
  // برسالة خادمٍ بعد الضغط على «حفظ» — بعد أن كتب المستخدم النموذج كلّه. حالةٌ عرضية بحتة
  // (خارج بصمة isDirty كنظيرتها للاسم) فلا تُنذر بفقد بيانات.
  const [emailError, setEmailError] = useState("");
  const [emailChecked, setEmailChecked] = useState(false);
  const [role, setRole] = useState<RoleKey>("cashier");
  const [customRoleId, setCustomRoleId] = useState<number | null>(null);
  const [branchId, setBranchId] = useState<string>("");
  const [phone, setPhone] = useState("");
  const [jobTitle, setJobTitle] = useState("");
  const [hiredAt, setHiredAt] = useState("");
  const [accessExpiryDate, setAccessExpiryDate] = useState("");
  const [linkEmployeeId, setLinkEmployeeId] = useState<number | null>(null);
  const [showDetailedTable, setShowDetailedTable] = useState(false);
  const [permsOverride, setPermsOverride] = useState<PermissionMap>({});
  const [operationPolicy, setOperationPolicy] =
    useState<OperationPolicy | null>(null);
  const [initialOperationPolicy, setInitialOperationPolicy] =
    useState<OperationPolicy | null>(null);
  const [policyEdited, setPolicyEdited] = useState(false);
  const [operationalCaps, setOperationalCaps] = useState<OperationalCaps | null>(null);
  const [capsEdited, setCapsEdited] = useState(false);
  const [operationPolicyRevision, setOperationPolicyRevision] = useState(0);
  const [isOwner, setIsOwner] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const [loaded, setLoaded] = useState(false);

  const search = useSearch();
  const passwordResetCardRef = useRef<HTMLDivElement | null>(null);
  const passwordResetFocusedRef = useRef(false);

  // لقطة القيم عند التحميل (وبعد كل حفظ ناجح) — أساس مقارنة حارس فقد البيانات (useUnsavedGuard).
  // مبنيّة من سجلّ الخادم مباشرةً (لا من الحالة) لتفادي سباق التحديثات المُجمَّعة عند setLoaded.
  const baselineRef = useRef<string>("");
  const policyGenerationRef = useRef(0);
  const submittedSaveRef = useRef<{ baseline: string; policyGeneration: number } | null>(null);

  useEffect(() => {
    if (detail.data && !loaded) {
      const u = detail.data;
      setName(u.name ?? "");
      setEmail(u.email ?? "");
      setUsername((u as { username?: string | null }).username ?? "");
      setRole((u.role as RoleKey) ?? "cashier");
      const uRoleId = (u as { customRoleId?: number | null }).customRoleId ?? null;
      setCustomRoleId(uRoleId);
      setBranchId(u.branchId ? String(u.branchId) : "");
      setPhone((u as { phone?: string | null }).phone ?? "");
      setJobTitle((u as { jobTitle?: string | null }).jobTitle ?? "");
      setHiredAt(toDateInput((u as { hiredAt?: unknown }).hiredAt));
      const initExpiry = (u as { accessExpiryDate?: string | null }).accessExpiryDate ?? "";
      const initLinkEmp = (u as { linkedEmployeeId?: number | null }).linkedEmployeeId ?? null;
      setAccessExpiryDate(initExpiry);
      setLinkEmployeeId(initLinkEmp);
      setPermsOverride(((u as { permissionsOverride?: PermissionMap | null }).permissionsOverride as PermissionMap) ?? {});
      const inherited = u.inheritedOperationPolicy;
      const legacyIndividual = applyLegacyIndividualOperationDenials({ version: 1, grants: {} }, u.role, u.permissionsOverride as PermissionMap | null, u.atomicPermissions as Record<string, boolean> | null);
      const initOperationPolicy =
        u.operationPolicy ??
        (u.resolvedOperationPolicy && inherited
          ? {
              ...individualOperationOverrides(u.resolvedOperationPolicy, inherited),
              grants: {
                ...legacyIndividual.grants,
                ...individualOperationOverrides(u.resolvedOperationPolicy, inherited).grants,
              },
              dataVisibility: {
                ...legacyIndividual.dataVisibility,
                ...individualOperationOverrides(u.resolvedOperationPolicy, inherited).dataVisibility,
              },
            }
          : null);
      setOperationPolicy(initOperationPolicy);
      setInitialOperationPolicy(initOperationPolicy);
      setOperationPolicyRevision(u.operationPolicyRevision ?? 0);
      const initCaps = (u.operationalCaps as OperationalCaps | null) ?? null;
      setOperationalCaps(initCaps);
      setIsOwner(!!(u as { isOwner?: boolean }).isOwner);
      baselineRef.current = JSON.stringify({
        name: u.name ?? "",
        email: u.email ?? "",
        username: (u as { username?: string | null }).username ?? "",
        role: (u.role as RoleKey) ?? "cashier",
        customRoleId: (u as { customRoleId?: number | null }).customRoleId ?? null,
        branchId: u.branchId ? String(u.branchId) : "",
        phone: (u as { phone?: string | null }).phone ?? "",
        jobTitle: (u as { jobTitle?: string | null }).jobTitle ?? "",
        hiredAt: toDateInput((u as { hiredAt?: unknown }).hiredAt),
        accessExpiryDate: initExpiry,
        linkEmployeeId: initLinkEmp,
        permsOverride: ((u as { permissionsOverride?: PermissionMap | null }).permissionsOverride as PermissionMap) ?? {},
        operationPolicy: initOperationPolicy,
        operationalCaps: initCaps,
        isOwner: !!(u as { isOwner?: boolean }).isOwner,
      });
      setLoaded(true);
    }
  }, [detail.data, loaded]);

  const snapshot = JSON.stringify({
      name,
      email,
      username,
      role,
      customRoleId,
      branchId,
      phone,
      jobTitle,
      hiredAt,
      accessExpiryDate,
      linkEmployeeId,
      permsOverride,
      operationPolicy,
      operationalCaps,
      isOwner,
    });
  const isDirty = loaded && snapshot !== baselineRef.current;
  useUnsavedGuard(isDirty);

  function invalidate() {
    return Promise.all([utils.users.list.invalidate(), utils.users.get.invalidate({ userId }), utils.users.effectivePermissions.invalidate({ userId })]);
  }

  const update = trpc.users.update.useMutation({
    onSuccess: async (result, variables) => {
      setDone("تمّ حفظ التعديلات بنجاح.");
      // الحفظ نجح ⇒ الحالة الحالية هي الأساس الجديد (وإلا يبقى الحارس يُنذر بفقد بيانات محفوظة فعلاً).
      if (submittedSaveRef.current) baselineRef.current = submittedSaveRef.current.baseline;
      if (variables.operationPolicy !== undefined &&
          submittedSaveRef.current?.policyGeneration === policyGenerationRef.current) {
        setOperationPolicyRevision(result.operationPolicyRevision);
        setInitialOperationPolicy(variables.operationPolicy);
        setPolicyEdited(false);
        setPermsOverride({});
      }
      if (variables.operationalCaps !== undefined) setCapsEdited(false);
      await invalidate();
    },
    onError: (e) => setError(e.message),
  });
  const setActive = trpc.users.setActive.useMutation({
    onSuccess: async () => { await invalidate(); },
    onError: (e) => setError(e.message),
  });
  const del = trpc.users.delete.useMutation({
    onSuccess: async () => {
      await utils.users.list.invalidate();
      bypassUnsavedGuard();
      navigate("/users");
    },
    onError: (e) => setError(e.message),
  });
  const selectedCustomRole = useMemo(
    () => (customRoleId ? customRoles.find((r) => r.id === customRoleId) : null),
    [customRoleId, customRoles]
  );
  const effectiveBaseRole = (selectedCustomRole?.baseRole as RoleKey) ?? role;

  const roleBasePerms = useMemo(() => {
    if (!selectedCustomRole) {
      return ROLE_TEMPLATES[role] ?? ROLE_TEMPLATES.user;
    }
    const roleBase = ROLE_TEMPLATES[effectiveBaseRole] ?? ROLE_TEMPLATES.user;
    return applyPermissionOverrides(roleBase, selectedCustomRole.permissions as PermissionMap | null);
  }, [selectedCustomRole, effectiveBaseRole, role]);

  const resolvedPerms = useMemo(
    () => applyPermissionOverrides(roleBasePerms, Object.keys(permsOverride).length ? permsOverride : null),
    [roleBasePerms, permsOverride]
  );

  const inheritedOperationPolicy = useMemo(() => {
    if (detail.data?.inheritedOperationPolicy && detail.data.customRoleId === customRoleId && detail.data.role === role) return detail.data.inheritedOperationPolicy;
    if (!selectedCustomRole?.operationPolicy) {
      const roleKey = String(selectedCustomRole?.key ?? effectiveBaseRole);
      if (hasRoleOperationPreset(roleKey))
        return buildDefaultRoleOperationPolicy(roleKey, effectiveBaseRole, roleBasePerms);
      return buildOperationPolicyFromLegacy(
        effectiveBaseRole,
        roleBasePerms,
        selectedCustomRole?.atomicPermissions as Record<string, boolean> | null | undefined,
        selectedCustomRole?.permissions as PermissionMap | null,
      );
    }
    return resolveOperationPolicy(
      effectiveBaseRole,
      roleBasePerms,
      selectedCustomRole.operationPolicy,
      null,
      selectedCustomRole.permissions as PermissionMap | null,
    );
  }, [effectiveBaseRole, roleBasePerms, selectedCustomRole, detail.data, customRoleId, role]);
  const inheritedOperationalCaps = useMemo(
    () => resolveOperationalCaps(
      String(selectedCustomRole?.key ?? effectiveBaseRole),
      selectedCustomRole?.operationalCaps as OperationalCaps | null,
      null,
      effectiveBaseRole,
    ),
    [selectedCustomRole, effectiveBaseRole],
  );

  // Ctrl/⌘+S ⇒ حفظ. بلا onCancel/Esc عمداً — الشاشة مكتظّة بقوائم منسدلة (الدور/الفرع) وEsc
  // يتعارض مع إغلاقها (تحذير الهوك نفسه).
  useSaveShortcuts({ onSave: () => submit(), enabled: !update.isPending });

  useEffect(() => {
    const section = new URLSearchParams(search).get("section");
    if (section !== "password-reset") {
      passwordResetFocusedRef.current = false;
      return;
    }
    if (passwordResetFocusedRef.current || detail.isLoading || !detail.data) return;
    if (!passwordResetCardRef.current) return;
    passwordResetFocusedRef.current = true;
    passwordResetCardRef.current.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [search, detail.isLoading, detail.data]);

  async function handleRoleChange(val: string) {
    const hasIndividualOverrides =
      Object.keys(operationPolicy?.grants ?? {}).length > 0 ||
      Object.keys(operationPolicy?.recordScopes ?? {}).length > 0 ||
      Object.keys(operationPolicy?.dataVisibility ?? {}).length > 0 ||
      Object.keys(permsOverride).length > 0 ||
      operationalCaps != null;
    if (
      hasIndividualOverrides &&
      !(await confirm({
        variant: "warning",
        title: "تغيير الدور",
        description:
          "سيُعاد هذا الحساب إلى وراثة الدور الجديد وتُزال استثناءاته الفردية الحالية. هل تتابع؟",
        confirmText: "تغيير الدور",
      }))
    )
      return;
    if (val.startsWith("custom:")) {
      const cid = Number(val.slice(7));
      setCustomRoleId(cid);
      setRole(
        (customRoles.find((row) => row.id === cid)?.baseRole as RoleKey) ??
          "user",
      );
    } else {
      setCustomRoleId(null);
      setRole(val as RoleKey);
    }
    setPermsOverride({});
    setOperationPolicy(null);
    setOperationalCaps(null);
    setCapsEdited(true);
    policyGenerationRef.current++;
    setPolicyEdited(true);
  }

  // Codex #958: عدّاداتُ تسلسلٍ لإسقاط الردودِ المتأخّرة. لو حرّرَ المستخدمُ الحقلَ من A إلى B
  // قبل رجوعِ استعلامِ A، كان setEmailError/setEmailChecked يُطبَّق على قيمة B بغير حقٍّ —
  // فيقفل الحفظَ ببريدٍ صالحٍ أو يمرّر بريداً مأخوذاً حتّى يرفضه الخادم. الحلّ: كلّ نداءٍ يأخذ
  // رقماً، ولا يُطبّق نتيجتَه إلّا إن كان **الأحدث**، وإن كانت القيمةُ المفحوصةُ لا تزال هي
  // القيمةَ الحاليّةَ في الحقل.
  const emailCheckSeqRef = useRef(0);
  const usernameCheckSeqRef = useRef(0);

  async function checkUsernameFn() {
    const v = username.trim().toLowerCase();
    if (!v) { setUsernameError(""); setUsernameChecked(false); return; }
    if (!USERNAME_REGEX.test(v)) {
      setUsernameError(USERNAME_POLICY_MSG);
      setUsernameChecked(false);
      return;
    }
    const seq = ++usernameCheckSeqRef.current;
    try {
      const ok = await utils.users.checkUsername.fetch({ username: v, excludeUserId: userId });
      // Codex #958: إسقاطُ نتيجةٍ متأخّرةٍ لقيمةٍ لم تعد الأحدث ولا مطابقةً لما في الحقل.
      if (seq !== usernameCheckSeqRef.current) return;
      if (v !== username.trim().toLowerCase()) return;
      setUsernameError(ok ? "" : "اسم المستخدم مستخدم مسبقاً.");
      setUsernameChecked(true);
    } catch {
      if (seq !== usernameCheckSeqRef.current) return;
      setUsernameChecked(false);
    }
  }

  /** نظير checkUsernameFn للبريد — `excludeUserId` يمنع أن يُبلَّغ بريدُ الحساب نفسه «مأخوذاً». */
  async function checkEmailFn() {
    const v = email.trim().toLowerCase();
    if (!v) { setEmailError(""); setEmailChecked(false); return; }
    if (!/^\S+@\S+\.\S+$/.test(v)) { setEmailError("بريد إلكتروني غير صالح."); setEmailChecked(false); return; }
    const seq = ++emailCheckSeqRef.current;
    try {
      const ok = await utils.users.checkEmail.fetch({ email: v, excludeUserId: userId });
      // Codex #958: نفس الحارس على البريد — لا نُطبّقُ نتيجةَ استعلامٍ لبريدٍ قديم.
      if (seq !== emailCheckSeqRef.current) return;
      if (v !== email.trim().toLowerCase()) return;
      setEmailError(ok ? "" : "هذا البريد مستخدم مسبقاً.");
      setEmailChecked(true);
    } catch {
      if (seq !== emailCheckSeqRef.current) return;
      setEmailChecked(false);
    }
  }

  /** توليد اسم مستخدم متاح من الاسم — نفس زرّ شاشة الإضافة. التفرّد يضمنه الخادم لا العميل. */
  async function fillSuggestedUsername() {
    const base = name.trim();
    if (!base) { setUsernameError("أدخل الاسم أولاً ليُشتقّ منه اسم المستخدم."); return; }
    try {
      const res = await utils.users.suggestUsername.fetch({ name: base });
      if (res.username) {
        setUsername(res.username);
        setUsernameError("");
        setUsernameChecked(true);
      } else {
        setUsernameError("تعذّر اقتراح اسم مستخدم تلقائياً — أدخله يدوياً أو استخدم البريد الإلكتروني.");
      }
    } catch {
      setUsernameError("تعذّر الاتصال لاقتراح اسم المستخدم — أدخله يدوياً.");
    }
  }

  function submit() {
    if (update.isPending) return;
    setError("");
    setDone("");
    if (!name.trim()) return setError("الاسم مطلوب.");
    if (usernameError) return setError(usernameError);
    if (emailError) return setError(emailError);
    const emailV = email.trim().toLowerCase();
    const usernameV = username.trim().toLowerCase();
    if (!emailV && !usernameV) return setError("يجب إبقاء بريد إلكتروني أو اسم مستخدم واحد على الأقل.");
    if (emailV && !/^\S+@\S+\.\S+$/.test(emailV)) return setError("بريد إلكتروني غير صالح.");
    if (usernameV && !USERNAME_REGEX.test(usernameV)) return setError(USERNAME_POLICY_MSG);
    if (hiredAt && !/^\d{4}-\d{2}-\d{2}$/.test(hiredAt)) return setError("تاريخ التوظيف غير صالح.");
    const override = diffFromPermissions(roleBasePerms, resolvedPerms);
    submittedSaveRef.current = {
      baseline: policyEdited ? JSON.stringify({ ...JSON.parse(snapshot), permsOverride: {} }) : snapshot,
      policyGeneration: policyGenerationRef.current,
    };
    // نرسل القيمتين دائماً: "" ⇒ مسح المعرّف صراحةً (الخادم يضمن بقاء معرّف واحد على الأقل).
    update.mutate({
      userId,
      name: name.trim(),
      email: emailV,
      username: usernameV,
      role: effectiveBaseRole,
      customRoleId,
      branchId: branchId ? Number(branchId) : null,
      phone: phone.trim() || null,
      jobTitle: jobTitle.trim() || null,
      hiredAt: hiredAt || null,
      accessExpiryDate: accessExpiryDate || "",
      linkEmployeeId,
      // isOwner: يُرسَل فقط إن كان المستخدم الحالي مالكاً (وإلا يتجاهله الخادم بحارس FORBIDDEN).
      ...(meIsOwner ? { isOwner } : {}),
      ...(!policyEdited ? { permissionsOverride: override } : {}),
      ...(policyEdited
        ? {
            operationPolicy,
            expectedOperationPolicyRevision: operationPolicyRevision,
          }
        : {}),
      ...(capsEdited ? { operationalCaps } : {}),
    });
  }

  async function handleDelete() {
    setError("");
    if (!usage.data?.clean) return;
    const label = name || u?.email || `#${userId}`;
    if (!(await confirm({
      variant: "danger",
      title: "حذف المستخدم نهائياً",
      description: `سيُحذف «${label}» نهائياً من القاعدة ولا يمكن التراجع. (متاح لأنّ الحساب نظيف بلا أي نشاط.) هل تتابع؟`,
      confirmText: "حذف نهائياً",
    }))) return;
    del.mutate({ userId });
  }

  const roleInfo = ROLES.find((r) => r.key === role);
  const customCount = Object.keys(operationPolicy?.grants ?? {}).length;
  // الدور المخصّص يحمل دوراً أساساً (baseRole) في العمود نفسه، والخادم يقيس عليه — فالفحص على
  // `role` صحيحٌ في الحالتين.
  /**
   * ⭐ الدورُ الفعّال = `baseRole` الدورِ المخصّص المختار، لا `role` المخزَّن على الحساب.
   *
   * أمسكت مراجعةُ Codex الفرقَ: `handleRoleChange` يضبط `customRoleId` وحده ويترك `role`
   * على قيمته القديمة، فمديرٌ (`admin`) بلا فرعٍ يُحوَّل إلى دورٍ مخصّص كان **يرى صفر
   * تحذير** — لأنّ الفحص يقيس على `admin` الباقية. والخادم `updateUser` يحلّ `baseRole`
   * الحقيقيّ للدور المختار **قبل** فرض إسناد الفرع، والأدوارُ المخصّصة لا تحمل `admin`
   * أساساً ⇒ الحفظ يسقط بالرسالة نفسها التي تدّعي هذه الشاشة التنبّؤ بها.
   */
  const effectiveRole: RoleKey = customRoleId
    ? (((
        customRoles.find((r: { id: number }) => Number(r.id) === customRoleId) as { baseRole?: string } | undefined
      )?.baseRole as RoleKey) ?? role)
    : role;
  const branchBlocks = branchId === "" && branchlessBreaksAccount(effectiveRole);

  if (!userId) return <div className="p-6 text-center text-muted-foreground">معرّف مستخدم غير صالح.</div>;
  if (detail.isLoading) return <LoadingState message="جارٍ تحميل بيانات المستخدم…" />;
  if (!detail.data)
    return (
      <div className="p-6 text-center text-muted-foreground">
        المستخدم غير موجود.{" "}
        <Link className="text-primary underline" href="/users">رجوع للقائمة</Link>
      </div>
    );

  const u = detail.data;
  const isActive = !!u.isActive;

  return (
    <div className="space-y-4">
      <PageHeader
        title="تعديل مستخدم"
        backHref="/users"
        backLabel="رجوع للمستخدمين"
      />

      <Card>
        <CardHeader><CardTitle className="text-base">بطاقة المستخدم</CardTitle></CardHeader>
        <CardContent className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3 text-sm">
          <div><div className="text-muted-foreground text-xs">المعرّف</div><div className="font-mono" dir="ltr">#{Number(u.id)}</div></div>
          <div><div className="text-muted-foreground text-xs">اسم المستخدم</div><div className="font-mono" dir="ltr">{(u as { username?: string | null }).username || "—"}</div></div>
          <div>
            <div className="text-muted-foreground text-xs">الدور الحالي</div>
            {/* دور مخصّص ⇒ تسميته الحقيقية + فئته الأساس (صدق العرض — لا «كاشير» مجرّدة). */}
            <div>
              {u.customRoleLabel ?? ROLE_LABEL[u.role] ?? u.role}
              {u.customRoleLabel ? (
                <span className="text-muted-foreground text-xs">
                  {" "}
                  (الفئة: {ROLE_LABEL[u.role] ?? u.role})
                </span>
              ) : null}
            </div>
          </div>
          <div>
            <div className="text-muted-foreground text-xs">الحالة</div>
            <span className={`inline-block rounded-full px-2 py-0.5 text-xs ${isActive ? "badge-status-active" : "badge-stock-out"}`}>
              {isActive ? "مفعّل" : "معطّل"}
            </span>
          </div>
          {(u as any).mustChangePassword && (
            <div>
              <div className="text-muted-foreground text-xs">كلمة المرور</div>
              <span className="text-xs text-[var(--stock-low)] font-medium inline-flex items-center gap-1"><AlertTriangle aria-hidden className="size-3.5" />تغيير إلزامي</span>
            </div>
          )}
          <div className="col-span-2 md:col-span-1 md:row-span-2 flex justify-center md:justify-end">
            <BarcodeDisplay
              barcodeSet={{ barcode128: `USER-${Number(u.id)}`, qrPayload: `USER-${Number(u.id)}`, displayLabel: `${u.name ?? ""}\nUSER-${Number(u.id)}` }}
              size="sm"
              showCode128={false}
            />
          </div>
        </CardContent>
      </Card>

      {/* الأثر الفعليّ الحاليّ (طبقة الشفافية ش١): «لماذا يرى هذا الحساب هذا؟» — مصدر كل صلاحية + القسم الفعليّ. */}
      <Card>
        <CardHeader><CardTitle className="text-base">الأثر الفعليّ لهذا الحساب</CardTitle></CardHeader>
        <CardContent>
          <EffectivePermissionsPanel userId={userId} />
        </CardContent>
      </Card>

      {/* عنصر نموذج حقيقي يلفّ حقول الحفظ الفعلية (كان غائباً — يمنع حفظ متصفح/تعبئة تلقائية ويكسر
          دلالة Enter-to-submit). لا يلفّ بطاقات الإجراءات المستقلة أسفله (إعادة تعيين كلمة المرور/
          إبطال الجلسات/2FA/الحذف) — لكلٍّ منها مطفَره الخاص. */}
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <div className="grid gap-4 lg:grid-cols-2">
          <Card>
            <CardHeader><CardTitle className="text-base">البيانات الأساسية</CardTitle></CardHeader>
            <CardContent className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="space-y-1">
            <Label htmlFor="name">الاسم *</Label>
            <Input id="name" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
              <div className="space-y-1">
            <div className="flex items-center justify-between">
              <Label htmlFor="username">اسم المستخدم (للدخول)</Label>
              {/* نظير زرّ شاشة الإضافة — حسابٌ قديم بلا اسم مستخدم كان يلزمه اختراعُ اسمٍ يدوياً
                  ثمّ انتظارُ رفض التفرّد من الخادم. */}
              <Button type="button" variant="ghost" size="sm" className="h-6 text-xs px-2 gap-1" onClick={() => void fillSuggestedUsername()}>
                <Zap aria-hidden className="size-3.5" /> توليد تلقائي
              </Button>
            </div>
            <Input
              id="username" dir="ltr" value={username}
              onChange={(e) => { setUsername(e.target.value); setUsernameChecked(false); setUsernameError(""); }}
              onBlur={() => void checkUsernameFn()}
              placeholder="مثال: marwa.ibrahim"
              className={usernameError ? "border-destructive" : usernameChecked && !usernameError ? "border-[var(--status-active)]" : ""}
            />
            {usernameError && <p className="text-xs text-destructive">{usernameError}</p>}
            {usernameChecked && !usernameError && username.trim() && <p className="text-xs text-money-positive inline-flex items-center gap-1"><Check aria-hidden className="size-3.5" />اسم المستخدم متاح</p>}
          </div>
              <div className="space-y-1">
                <Label htmlFor="email">
                  البريد الإلكتروني{" "}
                  <span className="text-muted-foreground font-normal">(اختياري)</span>
                </Label>
                <Input
              id="email" dir="ltr" value={email}
              onChange={(e) => { setEmail(e.target.value); setEmailChecked(false); setEmailError(""); }}
              onBlur={() => void checkEmailFn()}
              placeholder="name@company.com"
              className={emailError ? "border-destructive" : emailChecked && !emailError ? "border-[var(--status-active)]" : ""}
            />
                {emailError && <p className="text-xs text-destructive">{emailError}</p>}
                {emailChecked && !emailError && email.trim() && <p className="text-xs text-money-positive inline-flex items-center gap-1"><Check aria-hidden className="size-3.5" />البريد متاح</p>}
              </div>
              <div className="space-y-1">
                <Label htmlFor="role">الدور</Label>
                <AppSelect
              id="role"
              value={customRoleId ? `custom:${customRoleId}` : role}
              onValueChange={(value) => void handleRoleChange(value)}
              disabled={update.isPending}
            >
              <optgroup label="أدوار النظام">
                {ROLE_OPTIONS.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
              </optgroup>
              {customRoles.length > 0 && (
                <optgroup label="أدوار مخصّصة">
                  {customRoles.map((r: any) => <option key={r.id} value={`custom:${r.id}`}>{r.label}</option>)}
                </optgroup>
              )}
            </AppSelect>
                {customRoleId ? (
              <p className="text-xs text-muted-foreground">دور مخصّص — صلاحياته تُدار من شاشة «الأدوار والصلاحيات».</p>
            ) : roleInfo ? <p className="text-xs text-muted-foreground">{roleInfo.description}</p> : null}
              </div>
              <div className="space-y-1">
            <Label htmlFor="branch">الفرع</Label>
            <AppSelect
              id="branch"
              className={`h-9 ${branchBlocks ? "border-[var(--sem-warn)]" : ""}`}
              value={branchId}
              onValueChange={(next) => setBranchId(next)}
            >
              <option value="">— بلا فرع —</option>
              {(branches.data ?? []).map((b) => <option key={Number(b.id)} value={String(b.id)}>{b.name}</option>)}
            </AppSelect>
            {branchBlocks && (
              <p className="text-xs text-[var(--sem-warn)] inline-flex items-start gap-1">
                <AlertTriangle aria-hidden className="size-3.5 mt-px shrink-0" />
                <span>هذا الدور لا يعبر الفروع: الحفظ سيُرفض برسالة «الحساب غير الإداري يجب أن يرتبط بفرع». اختر فرعاً قبل الحفظ.</span>
              </p>
            )}
          </div>
              {/* مالك النظام (isOwner): يظهر فقط للمالك الحالي (حارس تصعيد الصلاحيات). المالك يتجاوز
              كل اعتماد ثنائي على السندات ويحتفظ بدور admin. */}
              {meIsOwner && (
                <div className="space-y-1 md:col-span-2">
                  <Label htmlFor="user-edit-is-owner" className="flex items-center gap-2">
                    <input
                  id="user-edit-is-owner"
                  type="checkbox"
                  aria-label="مالك النظام"
                  className="size-4"
                  checked={isOwner}
                  onChange={(e) => setIsOwner(e.target.checked)}
                  disabled={userId === (me.data?.id as number | undefined) && isOwner}
                />
                    <span>
                      مالك النظام{" "}
                      <span className="text-xs text-[var(--sem-warn)] bg-[var(--sem-warn-bg)] rounded px-1.5 py-0.5 mr-1">صلاحيات خاصة</span>
                    </span>
                  </Label>
                  <p className="text-xs text-muted-foreground">
                يتجاوز الاعتماد الثنائي وسقوف العمليات على السندات. لا يمكنك سحب الصفة عن نفسك.
              </p>
                </div>
              )}

              {/* حقلان يملكهما نموذج الإضافة ولا يقبلهما `users.update` — يُعرضان للقراءة بسببهما
              المكتوب بدل أن يغيبا صامتَين، فالغياب الصامت هو ما يجعل الشاشة تبدو ناقصة. */}
              <div className="space-y-1 md:col-span-2 border-t pt-3">
            <Label htmlFor="user-edit-must-change" className="flex items-center gap-2">
              <input
                id="user-edit-must-change"
                type="checkbox"
                aria-label="إلزام تغيير كلمة المرور عند أول دخول"
                className="size-4"
                checked={!!(u as { mustChangePassword?: boolean }).mustChangePassword}
                disabled
                readOnly
                aria-describedby="user-mustchange-lock"
              />
              <span className="text-muted-foreground">إلزام تغيير كلمة المرور عند أول دخول</span>
            </Label>
            <p id="user-mustchange-lock" className="text-xs text-muted-foreground">
              يُرفَع عند إنشاء الحساب وحده، ويُخفَض تلقائياً عند تعيين المستخدم لكلمته الجديدة؛ وتُدار كلمات المرور ورموز الاستعادة من بطاقة «إدارة كلمة المرور» أسفل الصفحة.
            </p>
          </div>
            </CardContent>
          </Card>

          {/* البيانات الوظيفية */}
          <Card>
        <CardHeader><CardTitle className="text-base">البيانات الوظيفية</CardTitle></CardHeader>
        <CardContent className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-1">
            <Label htmlFor="phone">رقم هاتف الاتصال</Label>
            <IntlPhoneInput id="phone" value={phone} onChange={setPhone} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="job">المسمى الوظيفي</Label>
            <Input id="job" value={jobTitle} onChange={(e) => setJobTitle(e.target.value)} placeholder="مثال: كاشير / محاسب" />
          </div>
          <div className="space-y-1">
            <Label htmlFor="hired">تاريخ التوظيف</Label>
            <Input id="hired" type="date" dir="ltr" value={hiredAt} onChange={(e) => setHiredAt(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="accessExpiry">تاريخ انتهاء الحساب تلقائياً (اختياري)</Label>
            <Input
              id="accessExpiry"
              type="date"
              dir="ltr"
              value={accessExpiryDate}
              onChange={(e) => setAccessExpiryDate(e.target.value)}
            />
          </div>
          <div className="md:col-span-2">
            <UserEmployeeLinkField
              value={linkEmployeeId}
              includeEmployeeId={(u as { linkedEmployeeId?: number | null }).linkedEmployeeId ?? null}
              linkedEmployeeName={(u as { linkedEmployeeName?: string | null }).linkedEmployeeName ?? null}
              onSelectEmployee={(emp) => setLinkEmployeeId(emp ? emp.id : null)}
            />
          </div>
          <div className="space-y-1 md:col-span-2">
            <Label htmlFor="edit-clone-user">نسخ الصلاحيات والسقوف من مستخدم آخر (اختياري)</Label>
            <AppSelect
              id="edit-clone-user"
              value=""
              onValueChange={(val) => {
                const uid = Number(val);
                const src = (cloneUsersQ.data?.rows ?? []).find((row) => Number(row.id) === uid);
                if (!src) return;
                setRole((src.role as RoleKey) ?? "user");
                setCustomRoleId((src.customRoleId as number | null) ?? null);
                setOperationPolicy(
                  cloneUserOperationPolicy(
                    {
                      role: src.role,
                      customRoleId: (src.customRoleId as number | null) ?? null,
                      operationPolicy: (src.operationPolicy as OperationPolicy | null) ?? null,
                      permissionsOverride:
                        ((src as { permissionsOverride?: PermissionMap | null }).permissionsOverride as PermissionMap | null) ??
                        null,
                      atomicPermissions:
                        ((src as { atomicPermissions?: Record<string, boolean> | null }).atomicPermissions as Record<string, boolean> | null) ??
                        null,
                    },
                    customRoles,
                  ),
                );
                setOperationalCaps((src.operationalCaps as OperationalCaps | null) ?? null);
                policyGenerationRef.current++;
                setPolicyEdited(true);
                setCapsEdited(true);
              }}
            >
              <option value="">اختر مستخدماً لنسخ دوره واستثناءاته وسقوفه...</option>
              {(cloneUsersQ.data?.rows ?? [])
                .filter((row) => Number(row.id) !== userId)
                .map((row) => (
                  <option key={row.id} value={String(row.id)}>
                    {row.name} ({row.customRoleLabel ?? row.role})
                  </option>
                ))}
            </AppSelect>
          </div>
        </CardContent>
      </Card>
        </div>

        {/* الصلاحيات */}
        <Card>
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-base">
            بطاقات الصلاحيات التشغيلية والاستثناءات الفردية
            {customCount > 0 && (
              <span className="text-2xs font-medium text-primary mr-2 align-middle">
                {customCount} مخصّص
              </span>
            )}
          </CardTitle>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setShowDetailedTable((v) => !v)}
            className="h-8 text-xs"
          >
            {showDetailedTable ? "عرض البطاقات الذكية (10 أقسام)" : "عرض الجدول التفصيلي المتقدم"}
          </Button>
        </CardHeader>
          <CardContent className="space-y-4">
            {customRoleId && (
              <div className="text-xs text-muted-foreground mb-3 flex items-center justify-between gap-2 p-2.5 rounded-lg bg-muted/40 border border-border flex-wrap">
                <div className="flex items-center gap-1.5">
                  <ShieldCheck aria-hidden="true" className="size-4 text-primary shrink-0" />
                  <span>
                    يستند إلى الدور المخصّص{" "}
                    <strong>«{selectedCustomRole?.label || `#${customRoleId}`}»</strong>
                    {" "}— المصفوفة أدناه للاستثناءات الفردية فقط.
                  </span>
                </div>
                <Link className="text-primary underline font-medium" href={`/roles/${customRoleId}/edit`}>
                تعديل قالب الدور الأصلي
              </Link>
              </div>
            )}
            {showDetailedTable ? (
              <OperationPermissionMatrix
                mode="user"
                value={operationPolicy}
                inherited={inheritedOperationPolicy}
                baseline={initialOperationPolicy}
                onChange={(policy) => {
                  policyGenerationRef.current++;
                  setOperationPolicy(policy);
                  setPolicyEdited(true);
                }}
                disabled={update.isPending}
                dailyOperationPaths={dailyOperationPaths(String(selectedCustomRole?.key ?? effectiveBaseRole), effectiveBaseRole)}
                operationalCaps={operationalCaps}
                inheritedOperationalCaps={inheritedOperationalCaps}
                onOperationalCapsChange={(caps) => {
                  setOperationalCaps(caps);
                  setCapsEdited(true);
                }}
              />
            ) : (
              <PermissionCardsMatrix
                mode="user"
                baseRole={effectiveBaseRole}
                modules={roleBasePerms}
                value={operationPolicy}
                inherited={inheritedOperationPolicy}
                onChange={(policy) => {
                  policyGenerationRef.current++;
                  setOperationPolicy(policy);
                  setPolicyEdited(true);
                }}
                disabled={update.isPending}
              />
            )}
            <LiveEffectiveMirrorPanel
              mode="user"
              baseRole={effectiveBaseRole}
              roleKey={selectedCustomRole?.key ?? effectiveBaseRole}
              roleLabel={selectedCustomRole?.label ?? ROLE_LABEL[effectiveBaseRole]}
              isOwner={isOwner}
              modules={roleBasePerms}
              value={operationPolicy}
              inherited={inheritedOperationPolicy}
              linkedEmployeeId={linkEmployeeId}
              onChange={(policy) => {
                policyGenerationRef.current++;
                setOperationPolicy(policy);
                setPolicyEdited(true);
              }}
            />
            <div className="mt-4 space-y-2 border-t pt-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm font-medium">السقوف الفردية</p>
                <Button type="button" size="sm" variant="outline" disabled={update.isPending || operationalCaps == null} onClick={() => { setOperationalCaps(null); setCapsEdited(true); }}>
                  وراثة جميع سقوف الدور
                </Button>
              </div>
              <OperationalCapsPanel
                caps={operationalCaps}
                inheritedCaps={inheritedOperationalCaps}
                inheritOnClear
                onChange={(caps) => { setOperationalCaps(caps); setCapsEdited(true); }}
                disabled={update.isPending}
              />
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="mt-3"
              disabled={update.isPending}
              onClick={() => {
                policyGenerationRef.current++;
                setOperationPolicy(null);
                setPermsOverride({});
                setPolicyEdited(true);
              }}
            >
              إزالة جميع الاستثناءات الفردية ووراثة الدور
            </Button>
          </CardContent>
        </Card>

        {error && <p className="text-sm text-destructive">{error}</p>}
        {done && <p className="text-sm text-money-positive">{done}</p>}

        <div className="flex flex-wrap gap-2">
        {/* type="submit" وبلا onClick مباشر — يعتمد على onSubmit في <form> وحده كمصدرٍ واحد
            (تفادياً لاستدعاء submit() مرّتين لو حمل الزرّ onClick أيضاً). */}
        <Button type="submit" disabled={update.isPending}>
          {update.isPending ? ACTION_LABELS.saving : "حفظ التعديلات"}
        </Button>
        {isActive ? (
          <Button
            type="button"
            variant="outline"
            onClick={() => void (async () => {
              if (!(await confirm({ variant: "danger", title: "تعطيل المستخدم", description: `لن يستطيع «${name || u.email}» الدخول وتُبطَل جلساته فوراً. هل تتابع؟`, confirmText: "تعطيل" }))) return;
              setActive.mutate({ userId, isActive: false });
            })()}
            disabled={setActive.isPending}
          >
            {setActive.isPending ? "…" : "تعطيل المستخدم"}
          </Button>
        ) : (
          <Button type="button" variant="outline" onClick={() => setActive.mutate({ userId, isActive: true })} disabled={setActive.isPending}>
            {setActive.isPending ? "…" : "إعادة تفعيل"}
          </Button>
        )}
        <Link href="/users"><Button type="button" variant="ghost">رجوع</Button></Link>
      </div>
      </form>

      <UserSecurityActionsGrid
        userId={userId}
        user={detail.data}
        displayName={name || u.email || `#${userId}`}
        branches={(branches.data ?? []).map((b) => ({ id: Number(b.id), name: b.name }))}
        isSupervisoryApprover={
          (effectiveBaseRole === "manager" || effectiveBaseRole === "admin" || isOwner) &&
          selectedCustomRole?.key !== "hr_specialist" &&
          isSupervisoryApproverAccount({
            baseRole: effectiveBaseRole,
            isOwner,
            effectivePolicy: resolveOperationPolicy(
              effectiveBaseRole,
              roleBasePerms,
              inheritedOperationPolicy,
              operationPolicy,
            ),
          })
        }
        usageData={usage.data}
        usageLoading={usage.isLoading}
        deletePending={del.isPending}
        onDelete={handleDelete}
        childrenFirstSlot={
          <UserDirectPasswordCard
            userId={userId}
            userName={name || u.name || ""}
            username={username || (u as { username?: string | null }).username}
            email={email || u.email}
            phone={phone || (u as { phone?: string | null }).phone}
            roleLabel={selectedCustomRole?.label ?? ROLE_LABEL[effectiveBaseRole]}
            branchName={
              branchId
                ? branches.data?.find((b) => String(b.id) === branchId)?.name ?? null
                : null
            }
            isCashCustodyRole={effectiveBaseRole === "cashier"}
            hasOpenShift={Boolean((u as { hasOpenShift?: boolean }).hasOpenShift)}
            isTemporarilyLocked={Boolean((u as { isTemporarilyLocked?: boolean }).isTemporarilyLocked)}
            isTempPasswordExpired={Boolean((u as { isTempPasswordExpired?: boolean }).isTempPasswordExpired)}
            cardRef={passwordResetCardRef}
          />
        }
      />
    </div>
  );
}
