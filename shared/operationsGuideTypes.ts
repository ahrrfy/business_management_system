export const OPERATIONS_GUIDE_VERSION = "v2.0" as const;

export type GuideId =
  | "hb1-inventory"
  | "hb2-purchases"
  | "hb3-finance"
  | "hb4-sales-crm"
  | "hb5-print-delivery"
  | "hb6-hr-ops"
  | "hb7-owner-confidential";

export type GuideTone = "teal" | "indigo" | "emerald" | "blue" | "amber" | "violet" | "crimson";

export type InteractiveLifecycleNode = {
  id: string;
  stepNumber: number;
  title: string;
  shortLabel: string;
  roleOwner: string;
  clickPath: string[];
  route: string;
  whatHappens: string;
  financialOrStockImpact: string;
  rightRule: string;
  wrongTrap: string;
  cheerTip: string;
};

export type InteractiveScreenPin = {
  id: string;
  num: number;
  zone: "tab" | "kpi" | "field" | "table" | "action";
  label: string;
  demoValue: string;
  title: string;
  explanation: string;
  shortcut?: string;
  guardNote?: string;
};

export type InteractiveScreenBlueprint = {
  id: string;
  title: string;
  subtitle: string;
  route: string;
  pins: InteractiveScreenPin[];
};

export type GuideGlossaryItem = {
  term: string;
  definition: string;
};

export type GuideCompareItem = {
  scenario: string;
  wrong: string;
  right: string;
  impact: string;
};

export type GuideTroubleshootItem = {
  issue: string;
  cause: string;
  fix: string;
  escalate: string;
};

export type GuideOnboardingDay = {
  day: string;
  focus: string;
  task: string;
};

export type InteractiveQuizQuestion = {
  id: string;
  question: string;
  options: [string, string, string];
  correctIndex: 0 | 1 | 2;
  correctFeedback: string;
  retryHint: string;
};

export type GuideDiagramAsset = {
  id: string;
  title: string;
  caption: string;
  src: string;
};

export type GuideMoraleCard = {
  kicker: string;
  title: string;
  message: string;
  milestones: Array<{ badge: string; desc: string }>;
};

export type GuideAnswerKeyGroup = {
  department: string;
  items: Array<{ q: string; a: string }>;
};

export type OperationsGuideSummary = {
  id: GuideId;
  numericId: number;
  code: string;
  numberLabel: string;
  title: string;
  subtitle: string;
  audience: string;
  confidential: boolean;
  tone: GuideTone;
  version: string;
  nodeCount: number;
  pinCount: number;
  quizCount: number;
  acknowledgedAt: string | null;
  acknowledgedVersion: string | null;
  lastPracticeScore: number | null;
};

export type OperationsGuideDetail = OperationsGuideSummary & {
  morale: GuideMoraleCard;
  glossary: GuideGlossaryItem[];
  lifecycleTitle: string;
  lifecycleSubtitle: string;
  lifecycleNodes: InteractiveLifecycleNode[];
  screenBlueprint: InteractiveScreenBlueprint;
  diagrams: GuideDiagramAsset[];
  comparisons: GuideCompareItem[];
  troubleshooting: GuideTroubleshootItem[];
  onboardingDays: GuideOnboardingDay[];
  practiceQuiz: InteractiveQuizQuestion[];
  /** Strictly populated ONLY on hb7-owner-confidential for Owner/Admin sessions. */
  executiveAnswerKeys?: GuideAnswerKeyGroup[];
};
