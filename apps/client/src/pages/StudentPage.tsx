import {budgetedValue} from '../subscriptionBudget';
import {  ref as dbRef } from "firebase/database";
import { motion } from "framer-motion";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { realtimeDb } from "../config/firebase";
import {
  ACHIEVEMENT_COLORS,
  ACHIEVEMENT_DESCRIPTIONS,
  ACHIEVEMENT_TITLES,
  getAchievementByLevel,
} from "../config/achievement";
import CuteToast from "../components/ui/CuteToast";
import NpcBubble from "../components/ui/NpcBubble";
import type { BattleQuestion, GroupId } from "../types/game";
import {
  getStudentState,
  joinGroup,
  leaveGroup,
  logBattleEvent,
  subscribeGroupCounts,
  subscribeGroupMembers,
  syncStudentBattleState,
  type GroupMemberSummary,
} from "../services/groupSession";
import {
  classCodeExists,
  emptyLiveRankingsBundle,
  isValidClassCode,
  subscribeOverallRankingsByClassCode,
  type LevelRankingEntry,
  type LiveRankingsBundle,
} from "../services/classCode";
import {
  getLessonByLevel,
  normalizeAnswer,
  pickRandomQuestion,
} from "../services/battleQuestions";
import { generateAiFinalReport, type AiFinalReport } from "../services/aiCoach";

type LevelStats = {
  correct: number;
  wrong: number;
};

type Facing = "up" | "down" | "left" | "right";

type Rect = { x: number; y: number; width: number; height: number };

type RankingScope = "class" | "myGroup" | "allGroups";

const STUDENT_ACHIEVEMENT_LABEL: Record<string, string> = {
  "4수01-04": "세 자리 수의 곱셈 계산과 의미를 이해해 문제를 해결해요",
  "4수01-07": "나눗셈에서 몫과 나머지의 관계를 이해해 계산해요",
};

type AchievementStandardUi = "4수01-04" | "4수01-07";

type CelebrationModalState = {
  variant: "level" | "grand";
  clearedLevel: number;
  lesson: number;
  correct: number;
  wrong: number;
  total: number;
  praise: string;
  achievementTitle: string;
  achievementDesc: string;
  standardCode: AchievementStandardUi;
  standardGuide: string;
};

function achievementStandardForLesson(lesson: number): AchievementStandardUi {
  return lesson <= 3 ? "4수01-04" : "4수01-07";
}

/** 이번 레벨 구간에서의 정·오답 수로 짧은 격려 문구 생성 */
function buildLevelPraise(correct: number, wrong: number): string {
  const total = correct + wrong;
  const accPct = total > 0 ? Math.round((correct / total) * 100) : 100;
  const bits: string[] = [];
  if (wrong === 0) {
    bits.push("이번 단계에서 오답 없이 목표(정답 15문항)까지 도달했어요.");
  } else if (wrong <= 2) {
    bits.push(`오답 ${wrong}번을 이겨 내고 목표를 완주했어요.`);
  } else {
    bits.push(`이번 단계에서 총 ${total}문제를 풀었고, 그중 정답 ${correct}문제를 맞혔어요.`);
  }
  if (accPct >= 90) bits.push(`정답률 ${accPct}%로 매우 안정적인 이해를 보여 주었습니다.`);
  else if (accPct >= 75) bits.push(`정답률 ${accPct}%로 양호한 편이에요.`);
  if (wrong > 3) bits.push("다음 단계에서는 문제를 천천히 읽고 검산하는 습관을 붙여 보세요.");
  return bits.join(" ");
}

/** 숲에 돌아다니는 몬스터 한 마리 (96×32 워크 스트립 공통) */
type WildMonster = {
  id: string;
  x: number;
  y: number;
  sprite: string;
};

const WILD_MONSTER_STRIPS = [
  "/sprites/slime_walk_strip.svg",
  "/sprites/bat_walk_strip.svg",
  "/sprites/ghost_walk_strip.svg",
  "/sprites/mushroom_walk_strip.svg",
  "/sprites/golem_walk_strip.svg",
] as const;

const WILD_MONSTER_COUNT_MIN = 4;
const WILD_MONSTER_COUNT_MAX = 5;

function pickWildMonsterCount() {
  return (
    WILD_MONSTER_COUNT_MIN +
    Math.floor(Math.random() * (WILD_MONSTER_COUNT_MAX - WILD_MONSTER_COUNT_MIN + 1))
  );
}

function shuffleStripOrder(count: number): string[] {
  const pool = [...WILD_MONSTER_STRIPS];
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j]!, pool[i]!];
  }
  return Array.from({ length: count }, (_, i) => pool[i % pool.length]!);
}

function spawnWildMonsters(playerPos?: { x: number; y: number }, count?: number): WildMonster[] {
  const n = count ?? pickWildMonsterCount();
  const sprites = shuffleStripOrder(n);
  const placed: Array<{ x: number; y: number }> = [];
  const out: WildMonster[] = [];
  for (let i = 0; i < n; i += 1) {
    const pos = randomMonsterPosition(playerPos, placed);
    placed.push(pos);
    out.push({
      id: `wm_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 7)}`,
      x: pos.x,
      y: pos.y,
      sprite: sprites[i]!,
    });
  }
  return out;
}

function seedMonsterVelocities(
  monsters: WildMonster[],
  ref: { current: Record<string, { vx: number; vy: number }> },
) {
  const next: Record<string, { vx: number; vy: number }> = {};
  for (const m of monsters) {
    next[m.id] = randomMonsterVelocity();
  }
  ref.current = next;
}

const ITEM_POOL = [
  "별 목걸이",
  "하트 배지",
  "리본 모자",
  "반짝 망토",
  "무지개 안경",
  "토끼 귀 장식",
];

/** 아이템 창고에 표시할 칸 수 (텍스트 타일만, 스프라이트 없음) */
const ITEM_WAREHOUSE_SLOTS = 16;

const WORLD_WIDTH = 640;
const WORLD_HEIGHT = 320;
const ENTITY_SIZE = 32;
const COLLISION_ENTITY_SIZE = 26;
const OBSTACLE_COLLISION_INSET = 6;

const MAP_OBSTACLES: Rect[] = [
  { x: 160, y: 70, width: 80, height: 42 },
  { x: 300, y: 138, width: 70, height: 56 },
  { x: 460, y: 60, width: 92, height: 40 },
  { x: 70, y: 212, width: 112, height: 40 },
  { x: 420, y: 230, width: 130, height: 46 },
];

/** 이동 방향 스프라이트: 상·우·하·좌 4방향 × 3프레임 */
const FACING_ROW: Record<Facing, number> = {
  up: 0,
  right: 1,
  down: 2,
  left: 3,
};

/** 캐릭터 고정 스프라이트 (선택 UI 없음) */
const PLAYABLE_CHARACTER = {
  id: "default",
  name: "탐험가",
  sprite: "/sprites/dog_walk_sheet.svg",
} as const;

const STUDENT_LOGIN_ID_STORAGE_KEY = "math4rpg_student_login_id";
const LEGACY_USER_ID_STORAGE_KEY = "math4rpg_user_id";

/** RTDB 경로 세그먼트로 쓸 수 없음: . # $ [ ] / */
function isValidStudentLoginKey(id: string): boolean {
  const t = id.trim();
  if (!t || t.length > 48) return false;
  return !/[.#$[\]/]/.test(t);
}

function formatDuration(seconds: number) {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function randomItem() {
  return ITEM_POOL[Math.floor(Math.random() * ITEM_POOL.length)];
}

const ITEM_DROP_CHANCE = 0.1;
const ITEM_CAPACITY = 128;
const MAX_ITEMS_PER_LEVEL = 3;

function shouldDropItem() {
  return Math.random() < ITEM_DROP_CHANCE;
}

function intersectsRect(entity: Rect, obstacle: Rect) {
  return !(
    entity.x + entity.width <= obstacle.x ||
    entity.x >= obstacle.x + obstacle.width ||
    entity.y + entity.height <= obstacle.y ||
    entity.y >= obstacle.y + obstacle.height
  );
}

function intersectsAnyObstacle(entity: Rect) {
  return MAP_OBSTACLES.some((obstacle) =>
    intersectsRect(entity, {
      x: obstacle.x + OBSTACLE_COLLISION_INSET,
      y: obstacle.y + OBSTACLE_COLLISION_INSET,
      width: Math.max(8, obstacle.width - OBSTACLE_COLLISION_INSET * 2),
      height: Math.max(8, obstacle.height - OBSTACLE_COLLISION_INSET * 2),
    }),
  );
}

function entityCollisionBox(center: { x: number; y: number }, size = COLLISION_ENTITY_SIZE): Rect {
  const half = size / 2;
  return {
    x: center.x - half,
    y: center.y - half,
    width: size,
    height: size,
  };
}

function randomMonsterPosition(
  playerPos?: { x: number; y: number },
  avoidOthers: Array<{ x: number; y: number }> = [],
) {
  for (let i = 0; i < 80; i += 1) {
    const candidate = {
      x: 24 + Math.floor(Math.random() * (WORLD_WIDTH - 48)),
      y: 24 + Math.floor(Math.random() * (WORLD_HEIGHT - 48)),
    };
    const hitbox = entityCollisionBox(candidate);
    const tooCloseToPlayer =
      playerPos != null &&
      Math.hypot(candidate.x - playerPos.x, candidate.y - playerPos.y) < 88;
    const tooCloseToPeer = avoidOthers.some(
      (o) => Math.hypot(candidate.x - o.x, candidate.y - o.y) < 56,
    );
    if (!intersectsAnyObstacle(hitbox) && !tooCloseToPlayer && !tooCloseToPeer) {
      return candidate;
    }
  }
  return { x: WORLD_WIDTH - 52, y: WORLD_HEIGHT - 52 };
}

/** 몬스터 배회: 느린 속도의 단위 방향 벡터 */
function randomMonsterVelocity() {
  const a = Math.random() * Math.PI * 2;
  const speed = 0.55 + Math.random() * 0.28;
  return { vx: Math.cos(a) * speed, vy: Math.sin(a) * speed };
}

function clampMonsterVelocity(v: { vx: number; vy: number }) {
  const len = Math.hypot(v.vx, v.vy) || 1;
  const target = 0.72;
  return { vx: (v.vx / len) * target, vy: (v.vy / len) * target };
}

const MONSTER_WANDER_MS = 340;
const MONSTER_WANDER_STEP = 2.1;
const JOINED_GROUP_STORAGE_KEY = "math4rpg_joined_group";
const BATTLE_DRAFT_STORAGE_PREFIX = "math4rpg_battle_draft_";
const BATTLE_DRAFT_TTL_MS = 1000 * 60 * 60 * 6;

function readJoinedGroupFromStorage(): GroupId | null {
  const raw = localStorage.getItem(JOINED_GROUP_STORAGE_KEY);
  const parsed = Number(raw);
  if (parsed >= 1 && parsed <= 5) return parsed as GroupId;
  return null;
}

function getBattleDraftStorageKey(userId: string) {
  return `${BATTLE_DRAFT_STORAGE_PREFIX}${userId}`;
}

type Particle = {
  x: number;
  y: number;
  size: number;
  vx: number;
  vy: number;
  alpha: number;
};

const PARALLAX_CLOUDS = [
  { left: "5%", top: "8%", scale: 1.1, duration: 62 },
  { left: "28%", top: "14%", scale: 0.9, duration: 74 },
  { left: "54%", top: "7%", scale: 1.2, duration: 68 },
  { left: "80%", top: "12%", scale: 0.95, duration: 78 },
] as const;

const FRONT_LEAVES = [
  { left: "4%", top: "18%", delay: 0 },
  { left: "12%", top: "82%", delay: 1.2 },
  { left: "88%", top: "10%", delay: 0.8 },
  { left: "94%", top: "74%", delay: 1.7 },
] as const;

export default function StudentPage() {
  const [selectedGroup, setSelectedGroup] = useState<GroupId>(1);
  const [joinedGroup, setJoinedGroup] = useState<GroupId | null>(() => readJoinedGroupFromStorage());
  const [message, setMessage] = useState<string>("");
  const [nickname, setNickname] = useState<string>(
    localStorage.getItem("math4rpg_nickname") ?? "",
  );
  const [classCode, setClassCode] = useState<string>(
    localStorage.getItem("math4rpg_class_code") ?? "",
  );
  const [studentLoginId, setStudentLoginId] = useState<string>(
    () =>
      localStorage.getItem(STUDENT_LOGIN_ID_STORAGE_KEY) ??
      localStorage.getItem(LEGACY_USER_ID_STORAGE_KEY) ??
      "",
  );
  const [counts, setCounts] = useState<Record<number, number>>({
    1: 0,
    2: 0,
    3: 0,
    4: 0,
    5: 0,
  });
  const [playerLevel, setPlayerLevel] = useState(1);
  const [hp, setHp] = useState(100);
  const [wrongStreak, setWrongStreak] = useState(0);
  const [levelCorrectCount, setLevelCorrectCount] = useState(0);
  const [currentQuestion, setCurrentQuestion] = useState<BattleQuestion | null>(null);
  const [subjectiveAnswer, setSubjectiveAnswer] = useState("");
  const [battleFeedback, setBattleFeedback] = useState("");
  const [isCleared, setIsCleared] = useState(false);
  const [totalAttempts, setTotalAttempts] = useState(0);
  const [totalCorrect, setTotalCorrect] = useState(0);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [earnedItems, setEarnedItems] = useState<string[]>([]);
  const [levelItemDrops, setLevelItemDrops] = useState<Record<number, number>>({
    1: 0,
    2: 0,
    3: 0,
    4: 0,
    5: 0,
    6: 0,
  });
  const [appearanceTier, setAppearanceTier] = useState(1);
  const [levelStats, setLevelStats] = useState<Record<number, LevelStats>>({
    1: { correct: 0, wrong: 0 },
    2: { correct: 0, wrong: 0 },
    3: { correct: 0, wrong: 0 },
    4: { correct: 0, wrong: 0 },
    5: { correct: 0, wrong: 0 },
    6: { correct: 0, wrong: 0 },
  });
  const [toasts, setToasts] = useState<
    Array<{ id: string; message: string; tone: "success" | "info" | "warning" }>
  >([]);
  const [aiFinalReport, setAiFinalReport] = useState<AiFinalReport | null>(null);
  const [aiFinalLoading, setAiFinalLoading] = useState(false);
  const [aiFinalError, setAiFinalError] = useState("");
  const [celebrationModal, setCelebrationModal] = useState<CelebrationModalState | null>(null);
  const celebrationOpenRef = useRef(false);

  const [playerPos, setPlayerPos] = useState({ x: 90, y: 120 });
  const [playerFacing, setPlayerFacing] = useState<Facing>("down");
  const [walkFrame, setWalkFrame] = useState(0);
  const [wildMonsters, setWildMonsters] = useState<WildMonster[]>(() => spawnWildMonsters());
  const [monsterFrame, setMonsterFrame] = useState(0);
  const [liveRankings, setLiveRankings] = useState<LiveRankingsBundle>(() => emptyLiveRankingsBundle());
  const [rankingScope, setRankingScope] = useState<RankingScope>("class");
  const [groupMembers, setGroupMembers] = useState<GroupMemberSummary[]>([]);
  const [isStateHydrated, setIsStateHydrated] = useState(false);
  const hydratedEntry=useRef("");
  const joinedGroupRef = useRef<GroupId | null>(null);
  const playfieldRef = useRef<HTMLDivElement | null>(null);
  const [heldDirection, setHeldDirection] = useState<string | null>(null);
  const particleCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const particleFrameRef = useRef<number | null>(null);
  const particlesRef = useRef<Particle[]>([]);
  const monsterVelRef = useRef<Record<string, { vx: number; vy: number }>>({});

  useEffect(() => {
    seedMonsterVelocities(wildMonsters, monsterVelRef);
    // 최초 스폰 팩만 시드 — 배회 중 setState마다 실행하면 안 됨
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const canvas = particleCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const initParticles = () => {
      particlesRef.current = Array.from({ length: 28 }, () => ({
        x: Math.random() * WORLD_WIDTH,
        y: Math.random() * WORLD_HEIGHT,
        size: 1 + Math.random() * 2.4,
        vx: -0.16 + Math.random() * 0.32,
        vy: -0.22 - Math.random() * 0.35,
        alpha: 0.2 + Math.random() * 0.35,
      }));
    };

    canvas.width = WORLD_WIDTH;
    canvas.height = WORLD_HEIGHT;
    initParticles();

    const draw = () => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      for (const p of particlesRef.current) {
        p.x += p.vx;
        p.y += p.vy;
        if (p.y < -8) {
          p.y = canvas.height + 6;
          p.x = Math.random() * canvas.width;
        }
        if (p.x < -8) p.x = canvas.width + 8;
        if (p.x > canvas.width + 8) p.x = -8;

        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(238, 255, 210, ${p.alpha})`;
        ctx.fill();
      }
      particleFrameRef.current = window.requestAnimationFrame(draw);
    };

    particleFrameRef.current = window.requestAnimationFrame(draw);
    return () => {
      if (particleFrameRef.current != null) {
        window.cancelAnimationFrame(particleFrameRef.current);
      }
    };
  }, []);

  const sessionUserId = useMemo(() => {
    const t = studentLoginId.trim();
    return isValidStudentLoginKey(t) ? t : "";
  }, [studentLoginId]);
  const sessionStartedAt = useMemo(() => Date.now(), []);
  const battleDraftStorageKey = useMemo(() => getBattleDraftStorageKey(sessionUserId), [sessionUserId]);

  const pushToast = useCallback(
    (message: string, tone: "success" | "info" | "warning" = "info") => {
      const id = crypto.randomUUID();
      setToasts((prev) => [...prev, { id, message, tone }]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((toast) => toast.id !== id));
      }, 2500);
    },
    [],
  );

  useEffect(() => {
    const code = classCode.trim();
    if (!isValidClassCode(code)) {
      setCounts({ 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 });
      return;
    }
    if(joinedGroup)return;
    let stop:(()=>void)|undefined;
    const timer=window.setTimeout(()=>{
      stop=subscribeGroupCounts(code, setCounts,()=>setMessage("모둠 인원을 확인하지 못했어요. 반코드와 연결 상태를 확인해 주세요."));
    },300);
    return ()=>{window.clearTimeout(timer);stop?.();};
  }, [classCode,joinedGroup]);

  useEffect(() => {
    if (!joinedGroup) {
      setGroupMembers([]);
      return;
    }
    const code = classCode.trim();
    if (!isValidClassCode(code)) {
      setGroupMembers([]);
      return;
    }
    return subscribeGroupMembers(joinedGroup, code, setGroupMembers,()=>setMessage("모둠 명단을 불러오지 못했어요. 선생님에게 알려 주세요."));
  }, [joinedGroup, classCode]);

  useEffect(() => {
    if (!joinedGroup || !isValidClassCode(classCode.trim())) {
      setLiveRankings(emptyLiveRankingsBundle());
      return;
    }
    return subscribeOverallRankingsByClassCode(classCode.trim(), setLiveRankings,()=>setMessage("우리 반 순위를 불러오지 못했어요. 선생님에게 알려 주세요."));
  }, [joinedGroup, classCode]);

  useEffect(() => {
    const timer = setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - sessionStartedAt) / 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, [sessionStartedAt]);

  useEffect(() => {
    joinedGroupRef.current = joinedGroup;
  }, [joinedGroup]);

  useEffect(() => {
    celebrationOpenRef.current = celebrationModal != null;
  }, [celebrationModal]);

  useEffect(() => {
    if (!celebrationModal) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      celebrationOpenRef.current = false;
      setCelebrationModal(null);
    };
    window.addEventListener("keydown", onEsc, true);
    return () => window.removeEventListener("keydown", onEsc, true);
  }, [celebrationModal]);

  useEffect(() => {
    if (joinedGroup) {
      localStorage.setItem(JOINED_GROUP_STORAGE_KEY, String(joinedGroup));
      return;
    }
    localStorage.removeItem(JOINED_GROUP_STORAGE_KEY);
  }, [joinedGroup]);

  useEffect(() => {
    let cancelled = false;
    if (!joinedGroup) {
      hydratedEntry.current="";
      setIsStateHydrated(false);
      return () => {
        cancelled = true;
      };
    }

    if(hydratedEntry.current===sessionUserId) {
      setIsStateHydrated(true); return;
    }
    (async () => {
      const persisted = await getStudentState(sessionUserId);
      if (cancelled) return;
      if (persisted) {
        const restoredLevel = persisted.level ?? 1;
        const restoredProgress = Math.min(
          100,
          Math.max(0, Math.round(Number(persisted.levelProgress ?? 0))),
        );
        setPlayerLevel(restoredLevel);
        setLevelCorrectCount(Math.max(0, Math.round((restoredProgress / 100) * 15)));
        setWrongStreak(persisted.wrongStreak ?? 0);
        setHp(persisted.hp ?? 100);
        setAppearanceTier(persisted.appearanceTier ?? 1);
        setEarnedItems(persisted.earnedItems ?? []);
        setTotalAttempts(persisted.totalAttempts ?? 0);
        setTotalCorrect(persisted.totalCorrect ?? 0);
      }
      setIsStateHydrated(true);
    })().catch(()=>{
      if(cancelled)return;
      setJoinedGroup(null);setIsStateHydrated(false);
      setMessage("진도를 불러오지 못했어요. 반코드와 연결 상태를 확인하고 다시 들어와 주세요.");
    });

    return () => {
      cancelled = true;
    };
  }, [joinedGroup, sessionUserId]);

  useEffect(() => {
    const raw = localStorage.getItem(battleDraftStorageKey);
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as {
        question?: BattleQuestion;
        subjectiveAnswer?: string;
        savedAt?: number;
      };
      const savedAt = Number(parsed?.savedAt ?? 0);
      const isExpired = savedAt <= 0 || Date.now() - savedAt > BATTLE_DRAFT_TTL_MS;
      if (isExpired || !parsed.question) {
        localStorage.removeItem(battleDraftStorageKey);
        return;
      }
      setCurrentQuestion(parsed.question);
      setSubjectiveAnswer(String(parsed.subjectiveAnswer ?? ""));
      setBattleFeedback("임시저장된 문제를 복원했어요.");
      pushToast("새로고침 전 문제를 복원했어요.", "info");
    } catch {
      localStorage.removeItem(battleDraftStorageKey);
    }
  }, [battleDraftStorageKey, pushToast]);

  useEffect(() => {
    if (!currentQuestion) {
      localStorage.removeItem(battleDraftStorageKey);
      return;
    }
    localStorage.setItem(
      battleDraftStorageKey,
      JSON.stringify({
        question: currentQuestion,
        subjectiveAnswer,
        savedAt: Date.now(),
      }),
    );
  }, [battleDraftStorageKey, currentQuestion, subjectiveAnswer]);

  useEffect(() => {
    if (!sessionUserId || !joinedGroup) return;
    const r = dbRef(realtimeDb, `students/${sessionUserId}`);
    return budgetedValue(r, (snap) => {
      const gid = snap.val()?.groupId;
      if (joinedGroupRef.current != null && (gid === null || gid === undefined)) {
        setJoinedGroup(null);
        setMessage("교사에 의해 모둠에서 제외되었습니다.");
        pushToast("모둠에서 나왔어요.", "warning");
      }
    },()=>{
      setJoinedGroup(null);setIsStateHydrated(false);
      setMessage("내 진도를 확인할 수 없어 게임을 멈췄어요. 선생님에게 알려 주세요.");
    });
  }, [sessionUserId, joinedGroup, pushToast]);

  useEffect(() => {
    const frame = playfieldRef.current?.parentElement;
    if (!joinedGroup || !frame) return;
    const resize = () => frame.style.setProperty("--forest-scale", String(frame.clientWidth / WORLD_WIDTH));
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(frame);
    return () => observer.disconnect();
  }, [joinedGroup]);

  const tryMove = useCallback(
    (code: string, event?: KeyboardEvent) => {
      if (celebrationOpenRef.current) return;
      if (!joinedGroupRef.current || currentQuestion || isCleared) return;
      const step = 12;
      let dx = 0;
      let dy = 0;
      let nextFacing: Facing = "down";
      switch (code) {
        case "ArrowUp":
        case "KeyW":
          dy = -step;
          nextFacing = "up";
          break;
        case "ArrowDown":
        case "KeyS":
          dy = step;
          nextFacing = "down";
          break;
        case "ArrowLeft":
        case "KeyA":
          dx = -step;
          nextFacing = "left";
          break;
        case "ArrowRight":
        case "KeyD":
          dx = step;
          nextFacing = "right";
          break;
        default:
          return;
      }
      event?.preventDefault();
      event?.stopPropagation();
      setPlayerPos((prev) => {
        const x = Math.max(
          ENTITY_SIZE / 2,
          Math.min(WORLD_WIDTH - ENTITY_SIZE / 2, prev.x + dx),
        );
        const y = Math.max(
          ENTITY_SIZE / 2,
          Math.min(WORLD_HEIGHT - ENTITY_SIZE / 2, prev.y + dy),
        );
        const hitbox = entityCollisionBox({ x, y });
        if (intersectsAnyObstacle(hitbox)) return prev;
        queueMicrotask(() => {
          setPlayerFacing(nextFacing);
          setWalkFrame((f) => (f + 1) % 3);
        });
        return { x, y };
      });
    },
    [currentQuestion, isCleared],
  );

  useEffect(() => {
    if (!joinedGroup || currentQuestion || isCleared) return;
    const onKeyDown = (e: KeyboardEvent) => {
      tryMove(e.code, e);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [joinedGroup, currentQuestion, isCleared, tryMove]);

  useEffect(() => {
    if (!heldDirection || !joinedGroup || currentQuestion || isCleared || celebrationModal) return;
    const stop = () => setHeldDirection(null);
    const timer = window.setInterval(() => tryMove(heldDirection), 130);
    window.addEventListener("blur", stop);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("blur", stop);
    };
  }, [heldDirection, joinedGroup, currentQuestion, isCleared, celebrationModal, tryMove]);

  useEffect(() => {
    if (!joinedGroup || currentQuestion) return;
    const t = window.setTimeout(() => playfieldRef.current?.focus({ preventScroll: true }), 200);
    return () => window.clearTimeout(t);
  }, [joinedGroup, currentQuestion]);

  useEffect(() => {
    if (currentQuestion || isCleared) return;
    const timer = window.setInterval(() => {
      setMonsterFrame((frame) => (frame + 1) % 3);
    }, 220);
    return () => window.clearInterval(timer);
  }, [currentQuestion, isCleared]);

  useEffect(() => {
    if (currentQuestion || isCleared) return;
    const id = window.setInterval(() => {
      setWildMonsters((prev) =>
        prev.map((m) => {
          let v = monsterVelRef.current[m.id];
          if (!v) {
            v = randomMonsterVelocity();
            monsterVelRef.current[m.id] = v;
          }
          if (Math.random() < 0.12) {
            const turn = (Math.random() - 0.5) * 0.9;
            const cos = Math.cos(turn);
            const sin = Math.sin(turn);
            const rx = v.vx * cos - v.vy * sin;
            const ry = v.vx * sin + v.vy * cos;
            v = clampMonsterVelocity({ vx: rx, vy: ry });
            monsterVelRef.current[m.id] = v;
          }
          const vel = monsterVelRef.current[m.id] ?? v;
          const rawX = m.x + vel.vx * MONSTER_WANDER_STEP;
          const rawY = m.y + vel.vy * MONSTER_WANDER_STEP;
          const half = ENTITY_SIZE / 2;
          let nx = rawX;
          let ny = rawY;
          if (rawX < half) {
            nx = half;
            monsterVelRef.current[m.id] = {
              vx: Math.abs(vel.vx) * 0.85 + 0.08,
              vy: vel.vy + (Math.random() - 0.5) * 0.2,
            };
          } else if (rawX > WORLD_WIDTH - half) {
            nx = WORLD_WIDTH - half;
            monsterVelRef.current[m.id] = {
              vx: -Math.abs(vel.vx) * 0.85 - 0.08,
              vy: vel.vy + (Math.random() - 0.5) * 0.2,
            };
          }
          if (rawY < half) {
            ny = half;
            const cur = monsterVelRef.current[m.id] ?? vel;
            monsterVelRef.current[m.id] = {
              vx: cur.vx + (Math.random() - 0.5) * 0.2,
              vy: Math.abs(cur.vy) * 0.85 + 0.08,
            };
          } else if (rawY > WORLD_HEIGHT - half) {
            ny = WORLD_HEIGHT - half;
            const cur = monsterVelRef.current[m.id] ?? vel;
            monsterVelRef.current[m.id] = {
              vx: cur.vx + (Math.random() - 0.5) * 0.2,
              vy: -Math.abs(cur.vy) * 0.85 - 0.08,
            };
          }
          monsterVelRef.current[m.id] = clampMonsterVelocity(monsterVelRef.current[m.id] ?? vel);
          const hitbox = entityCollisionBox({ x: nx, y: ny });
          if (intersectsAnyObstacle(hitbox)) {
            monsterVelRef.current[m.id] = randomMonsterVelocity();
            return m;
          }
          return { ...m, x: nx, y: ny };
        }),
      );
    }, MONSTER_WANDER_MS);
    return () => window.clearInterval(id);
  }, [currentQuestion, isCleared]);

  useEffect(() => {
    if (!joinedGroup || currentQuestion || isCleared || celebrationModal) return;
    const hit = wildMonsters.some(
      (m) => Math.hypot(playerPos.x - m.x, playerPos.y - m.y) < 38,
    );
    if (hit) {
      setHeldDirection(null);
      const question = pickRandomQuestion(playerLevel);
      setCurrentQuestion(question);
      setBattleFeedback("");
      setSubjectiveAnswer("");
      pushToast("몬스터를 만났어요! 문제에 도전하세요.", "info");
    }
  }, [
    joinedGroup,
    playerPos,
    wildMonsters,
    currentQuestion,
    playerLevel,
    isCleared,
    celebrationModal,
    pushToast,
  ]);

  const handleJoin = useCallback(async () => {
    const trimmed = nickname.trim();
    if (!trimmed) {
      setMessage("닉네임을 먼저 입력해 주세요.");
      return;
    }
    if (trimmed.length > 80) {
      setMessage("닉네임은 80자 이내로 입력해 주세요.");
      return;
    }
    const idRaw = studentLoginId.trim();
    if (!idRaw) {
      setMessage("내 접속 코드를 입력해 주세요. (다시 들어올 때도 같은 코드를 쓰면 이어하기 됩니다.)");
      return;
    }
    if (idRaw.length > 48) {
      setMessage("내 접속 코드는 48자 이내로 입력해 주세요.");
      return;
    }
    if (!isValidStudentLoginKey(idRaw)) {
      setMessage('내 접속 코드에는 . # $ [ ] / 문자를 쓸 수 없어요.');
      return;
    }
    const studentId = idRaw;
    const code = classCode.trim();
    if (!isValidClassCode(code)) {
      setMessage("반코드는 숫자 5자리로 입력해 주세요.");
      return;
    }
    try {
      const exists = await classCodeExists(code);
      if (!exists) {
        setMessage("존재하지 않는 반코드입니다.");
        return;
      }
      localStorage.setItem("math4rpg_nickname", trimmed);
      localStorage.setItem("math4rpg_class_code", code);
      localStorage.setItem(STUDENT_LOGIN_ID_STORAGE_KEY, studentId);
      localStorage.setItem(LEGACY_USER_ID_STORAGE_KEY, studentId);
      const persisted = await joinGroup(selectedGroup, studentId, trimmed, code);
      const restoredLevel = persisted?.level ?? 1;
      const restoredProgress = Math.min(
        100,
        Math.max(0, Math.round(Number(persisted?.levelProgress ?? 0))),
      );
      if (persisted) {
        setPlayerLevel(restoredLevel);
        setLevelCorrectCount(Math.max(0, Math.round((restoredProgress / 100) * 15)));
        setWrongStreak(persisted.wrongStreak ?? 0);
        setHp(persisted.hp ?? 100);
        setAppearanceTier(persisted.appearanceTier ?? 1);
        setEarnedItems(persisted.earnedItems ?? []);
        setTotalAttempts(persisted.totalAttempts ?? 0);
        setTotalCorrect(persisted.totalCorrect ?? 0);
      }
      hydratedEntry.current=studentId;
      setJoinedGroup(selectedGroup);
      {
        const pack = spawnWildMonsters(playerPos);
        seedMonsterVelocities(pack, monsterVelRef);
        setWildMonsters(pack);
      }
      setMessage(`${selectedGroup}모둠 입장 완료`);
      pushToast(`${selectedGroup}모둠에 입장했어요!`, "success");
      if (persisted && (restoredLevel > 1 || restoredProgress > 0)) {
        pushToast(`Lv${restoredLevel} 진도를 이어갑니다.`, "info");
      }
    } catch (error) {
      const text = error instanceof Error && !/permission|denied|network/i.test(error.message) ?
        error.message : "입장하지 못했어요. 반코드와 연결 상태를 확인하고 선생님에게 알려 주세요.";
      setMessage(text);
      pushToast(text, "warning");
    }
  }, [
    nickname,
    studentLoginId,
    classCode,
    selectedGroup,
    playerPos,
    pushToast,
  ]);

  const handleLeave = async () => {
    if (!joinedGroup) return;
    try {
      await leaveGroup(joinedGroup,sessionUserId,nickname || "학생");
    } catch {
      pushToast("퇴장 처리를 확인하지 못했어요. 연결을 확인하고 다시 시도해 주세요.","warning");
      return;
    }
    setJoinedGroup(null);
    setHeldDirection(null);
    setMessage(`${joinedGroup}모둠에서 퇴장했습니다.`);
    pushToast("모둠에서 나왔어요.", "info");
  };

  const handleAnswer = (submitted: string) => {
    if (!currentQuestion) return;
    const isCorrect =
      normalizeAnswer(submitted) === normalizeAnswer(currentQuestion.answer);
    const nextAttempts = totalAttempts + 1;
    setTotalAttempts(nextAttempts);

    if (isCorrect) {
      setLevelStats((prev) => ({
        ...prev,
        [playerLevel]: {
          correct: prev[playerLevel].correct + 1,
          wrong: prev[playerLevel].wrong,
        },
      }));
      const nextCorrect = levelCorrectCount + 1;
      const nextTotalCorrect = totalCorrect + 1;
      setLevelCorrectCount(nextCorrect);
      setTotalCorrect(nextTotalCorrect);
      setWrongStreak(0);
      const levelDropCount = levelItemDrops[playerLevel] ?? 0;
      const canDropByLevel = levelDropCount < MAX_ITEMS_PER_LEVEL;
      const warehouseFull = earnedItems.length >= ITEM_CAPACITY;
      const droppedItem = !warehouseFull && canDropByLevel && shouldDropItem() ? randomItem() : null;
      if (droppedItem) {
        setEarnedItems((prev) => [...prev, droppedItem]);
        setLevelItemDrops((prev) => ({
          ...prev,
          [playerLevel]: (prev[playerLevel] ?? 0) + 1,
        }));
      }
      const nextTier = Math.min(6, Math.floor(nextTotalCorrect / 5) + 1);
      setAppearanceTier(nextTier);
      setBattleFeedback(
        droppedItem
          ? `정답! 몬스터 처치 성공 (+${droppedItem}) / ${currentQuestion.explanation}`
          : warehouseFull
            ? `정답! 아이템 창고가 가득 찼어요. / ${currentQuestion.explanation}`
            : canDropByLevel
            ? `정답! 몬스터 처치 성공 (이번에는 아이템 없음) / ${currentQuestion.explanation}`
            : `정답! 몬스터 처치 성공 (이 레벨 아이템은 최대 ${MAX_ITEMS_PER_LEVEL}개 획득 완료) / ${currentQuestion.explanation}`,
      );
      pushToast(
        droppedItem
          ? `정답! ${droppedItem} 획득`
          : warehouseFull
            ? "정답! 아이템 창고가 가득 찼어요."
            : canDropByLevel
            ? "정답! 이번에는 아이템이 드랍되지 않았어요."
            : `정답! 이 레벨 아이템은 최대 ${MAX_ITEMS_PER_LEVEL}개까지 획득할 수 있어요.`,
        "success",
      );
      {
        const pack = spawnWildMonsters(playerPos);
        seedMonsterVelocities(pack, monsterVelRef);
        setWildMonsters(pack);
      }
      if (joinedGroup) {
        void logBattleEvent({
          type: "BATTLE_CORRECT",
          userId: sessionUserId,
          userName: nickname || "학생",
          classCode: classCode.trim(),
          groupId: joinedGroup,
          extra: {
            questionId: currentQuestion.id,
            level: playerLevel,
            lesson: currentQuestion.lesson,
            questionType: currentQuestion.type,
            questionKind: currentQuestion.questionKind ?? "computation",
            achievementStandard: currentQuestion.achievementStandard,
          },
        }).catch(()=>pushToast("이번 활동을 기록하지 못했어요. 선생님에게 알려 주세요.","warning"));
      }

      if (nextCorrect >= 15) {
        const clearedLevel = playerLevel;
        const prevLv = levelStats[clearedLevel];
        const correctAtLevel = prevLv.correct + 1;
        const wrongAtLevel = prevLv.wrong;
        const totalAtLevel = correctAtLevel + wrongAtLevel;
        const lessonNum = getLessonByLevel(clearedLevel);
        const ach = getAchievementByLevel(clearedLevel);
        const standardCode = achievementStandardForLesson(lessonNum);
        const praiseBase = buildLevelPraise(correctAtLevel, wrongAtLevel);

        celebrationOpenRef.current = true;
        if (playerLevel < 6) {
          const nextLevel = playerLevel + 1;
          setCelebrationModal({
            variant: "level",
            clearedLevel,
            lesson: lessonNum,
            correct: correctAtLevel,
            wrong: wrongAtLevel,
            total: totalAtLevel,
            praise: praiseBase,
            achievementTitle: ACHIEVEMENT_TITLES[ach],
            achievementDesc: ACHIEVEMENT_DESCRIPTIONS[ach],
            standardCode,
            standardGuide: STUDENT_ACHIEVEMENT_LABEL[standardCode],
          });
          setPlayerLevel((prev) => prev + 1);
          setLevelCorrectCount(0);
          setHp((prev) => Math.min(100, prev + 10));
          setBattleFeedback("레벨업 성공! 다음 차시 문제로 진행합니다.");
          if (joinedGroup) {
            void logBattleEvent({
              type: "LEVEL_UP",
              userId: sessionUserId,
              userName: nickname || "학생",
              classCode: classCode.trim(),
              groupId: joinedGroup,
              extra: { level: nextLevel },
            }).catch(()=>pushToast("이번 활동을 기록하지 못했어요. 선생님에게 알려 주세요.","warning"));
          }
        } else {
          setCelebrationModal({
            variant: "grand",
            clearedLevel,
            lesson: lessonNum,
            correct: correctAtLevel,
            wrong: wrongAtLevel,
            total: totalAtLevel,
            praise: `${praiseBase} 마지막 단계까지 완주했어요!`,
            achievementTitle: ACHIEVEMENT_TITLES[ach],
            achievementDesc: ACHIEVEMENT_DESCRIPTIONS[ach],
            standardCode,
            standardGuide: STUDENT_ACHIEVEMENT_LABEL[standardCode],
          });
          setIsCleared(true);
          setBattleFeedback("만렙입니다! 레벨6 목표 15문항을 달성했습니다.");
          if (joinedGroup) {
            void logBattleEvent({
              type: "GAME_CLEAR",
              userId: sessionUserId,
              userName: nickname || "학생",
              classCode: classCode.trim(),
              groupId: joinedGroup,
              extra: { level: 6 },
            }).catch(()=>pushToast("이번 활동을 기록하지 못했어요. 선생님에게 알려 주세요.","warning"));
          }
        }
      }
    } else {
      setLevelStats((prev) => ({
        ...prev,
        [playerLevel]: {
          correct: prev[playerLevel].correct,
          wrong: prev[playerLevel].wrong + 1,
        },
      }));
      const nextWrong = wrongStreak + 1;
      setWrongStreak(nextWrong);
      // 오답 직후 같은 몬스터와 다시 부딪혀 다음 문제가 열리지 않도록 거리를 둔다.
      const placed = wildMonsters.filter((m) => Math.hypot(playerPos.x - m.x, playerPos.y - m.y) >= 38);
      setWildMonsters(wildMonsters.map((monster) => {
        if (placed.includes(monster)) return monster;
        const moved = { ...monster, ...randomMonsterPosition(playerPos, placed) };
        placed.push(moved);
        return moved;
      }));
      setHp((prev) => Math.max(0, prev - 20));
      setBattleFeedback(
        `오답! 데미지 -20 / 정답: ${currentQuestion.answer.replaceAll("...", " ... ")}`,
      );
      pushToast("오답! 체력이 줄었어요.", "warning");
      if (joinedGroup) {
        void logBattleEvent({
          type: "BATTLE_WRONG",
          userId: sessionUserId,
          userName: nickname || "학생",
          classCode: classCode.trim(),
          groupId: joinedGroup,
          extra: {
            questionId: currentQuestion.id,
            level: playerLevel,
            lesson: currentQuestion.lesson,
            questionType: currentQuestion.type,
            questionKind: currentQuestion.questionKind ?? "computation",
            achievementStandard: currentQuestion.achievementStandard,
          },
        }).catch(()=>pushToast("이번 활동을 기록하지 못했어요. 선생님에게 알려 주세요.","warning"));
      }

      if (nextWrong >= 3) {
        if (playerLevel > 1) {
          const nextLevel = playerLevel - 1;
          setPlayerLevel((prev) => prev - 1);
          setLevelCorrectCount(0);
          setWrongStreak(0);
          setBattleFeedback("오답 3회로 레벨 다운되었습니다.");
          if (joinedGroup) {
            void logBattleEvent({
              type: "LEVEL_DOWN",
              userId: sessionUserId,
              userName: nickname || "학생",
              classCode: classCode.trim(),
              groupId: joinedGroup,
              extra: { level: nextLevel },
            }).catch(()=>pushToast("이번 활동을 기록하지 못했어요. 선생님에게 알려 주세요.","warning"));
          }
        } else {
          setWrongStreak(0);
          setBattleFeedback("오답 3회지만 레벨1은 다운그레이드되지 않습니다.");
        }
      }
    }
    setCurrentQuestion(null);
    setSubjectiveAnswer("");
  };

  const achievement = getAchievementByLevel(playerLevel);
  const lesson = getLessonByLevel(playerLevel);
  const progressPercent = Math.min(100, Math.round((levelCorrectCount / 15) * 100));
  const recentAccuracy =
    totalAttempts === 0 ? 0 : Math.round((totalCorrect / totalAttempts) * 100);
  const totalWrong = totalAttempts - totalCorrect;

  useEffect(() => {
    if (!joinedGroup || !isStateHydrated) return;
    void syncStudentBattleState({
      userId: sessionUserId,
      userName: nickname || "학생",
      classCode: classCode.trim(),
      groupId: joinedGroup,
      level: playerLevel,
      levelProgress: progressPercent,
      recentAccuracy,
      totalAttempts,
      totalCorrect,
      wrongStreak,
      hp,
      appearanceTier,
      earnedItems,
    }).catch(()=>pushToast("진도를 저장하지 못했어요. 선생님에게 알려 주세요.","warning"));
  }, [
    joinedGroup,
    sessionUserId,
    nickname,
    classCode,
    playerLevel,
    progressPercent,
    recentAccuracy,
    totalAttempts,
    totalCorrect,
    wrongStreak,
    hp,
    appearanceTier,
    earnedItems,
    isStateHydrated,
    pushToast,
  ]);

  const displayMembers = useMemo((): GroupMemberSummary[] => {
    if (!joinedGroup) return [];
    const list: GroupMemberSummary[] =
      groupMembers.length > 0
        ? [...groupMembers]
        : [{ userId: sessionUserId, userName: nickname.trim() || "나", joinedAt: 0 }];
    if (!list.some((m) => m.userId === sessionUserId)) {
      list.push({
        userId: sessionUserId,
        userName: nickname.trim() || "나",
        joinedAt: Date.now(),
      });
    }
    list.sort((a, b) => a.joinedAt - b.joinedAt);
    return list;
  }, [joinedGroup, groupMembers, sessionUserId, nickname]);

  const partySize = displayMembers.length;

  const rankingRows: LevelRankingEntry[] = useMemo(() => {
    if (rankingScope === "class") return liveRankings.classOverall;
    if (rankingScope === "myGroup" && joinedGroup != null) {
      return liveRankings.perGroupOverall[joinedGroup] ?? [];
    }
    return [];
  }, [liveRankings, rankingScope, joinedGroup]);

  const rankingSubLine = useMemo(() => {
    if (rankingScope === "class") {
      return "반 전체 개인 랭킹 · 전체 점수";
    }
    if (rankingScope === "myGroup" && joinedGroup != null) {
      return `${joinedGroup}모둠 내 개인 랭킹 · 전체 점수`;
    }
    return "모둠 대항 랭킹 · 전체 점수";
  }, [rankingScope, joinedGroup]);

  const groupRankingRows = useMemo(() => {
    const groups = liveRankings.perGroupOverall;
    const rows = ([1, 2, 3, 4, 5] as GroupId[]).map((gid) => {
      const members = groups[gid] ?? [];
      const memberCount = members.length;
      const totalScore = members.reduce((sum, row) => sum + row.totalScore, 0);
      const totalAccuracy = members.reduce((sum, row) => sum + row.recentAccuracy, 0);
      const avgScore = memberCount > 0 ? Math.round(totalScore / memberCount) : 0;
      const avgAccuracy = memberCount > 0 ? Math.round(totalAccuracy / memberCount) : 0;
      const topScore = memberCount > 0 ? Math.max(...members.map((row) => row.totalScore)) : 0;
      const onlineCount = members.filter((row) => row.online).length;
      return { groupId: gid, memberCount, avgScore, avgAccuracy, topScore, onlineCount };
    });
    return rows.sort((a, b) => {
      if (b.avgScore !== a.avgScore) return b.avgScore - a.avgScore;
      if (b.avgAccuracy !== a.avgAccuracy) return b.avgAccuracy - a.avgAccuracy;
      if (b.memberCount !== a.memberCount) return b.memberCount - a.memberCount;
      return b.topScore - a.topScore;
    });
  }, [liveRankings]);

  const canAttemptJoin = useMemo(
    () =>
      nickname.trim().length > 0 &&
      sessionUserId.length > 0 &&
      isValidClassCode(classCode.trim()),
    [nickname, sessionUserId, classCode],
  );

  const forestScene = (
    <>
      <div className="game-layer game-layer--back" aria-hidden>
        <div className="game-map-backdrop" />
        <div className="game-parallax-hills game-parallax-hills--far" />
        <div className="game-parallax-hills game-parallax-hills--mid" />
        <div className="game-parallax-clouds">
          {PARALLAX_CLOUDS.map((cloud, idx) => (
            <span
              key={`cloud-${idx}`}
              className="game-parallax-cloud"
              style={
                {
                  "--cloud-left": cloud.left,
                  "--cloud-top": cloud.top,
                  "--cloud-scale": cloud.scale,
                  "--cloud-duration": `${cloud.duration}s`,
                } as CSSProperties
              }
            />
          ))}
        </div>
      </div>

      <div className="game-layer game-layer--mid" aria-hidden>
        <div className="game-map-path" />
        <div className="game-map-decor">
          <span className="game-map-tree" style={{ left: 22, top: 198 }} />
          <span className="game-map-tree game-map-tree--pine" style={{ left: 598, top: 42 }} />
          <span className="game-map-tree" style={{ left: 520, top: 228 }} />
          <span className="game-map-flower" style={{ left: 110, top: 268 }} />
          <span className="game-map-flower game-map-flower--pink" style={{ left: 380, top: 288 }} />
          <span className="game-map-flower game-map-flower--yellow" style={{ left: 250, top: 52 }} />
          <span className="game-map-flower" style={{ left: 470, top: 118 }} />
          <span className="game-map-bush" style={{ left: 44, top: 88 }} />
          <span className="game-map-bush" style={{ left: 560, top: 168 }} />
        </div>
        <div className="game-tiles" />
        {MAP_OBSTACLES.map((obstacle, index) => (
          <div
            key={`${obstacle.x}-${obstacle.y}-${index}`}
            className="map-obstacle"
            style={{
              left: `${obstacle.x}px`,
              top: `${obstacle.y}px`,
              width: `${obstacle.width}px`,
              height: `${obstacle.height}px`,
            }}
          />
        ))}
      </div>

      <canvas ref={particleCanvasRef} className="game-particle-canvas" aria-hidden />
      <motion.div
        className="player-sprite"
        style={{ left: `${playerPos.x}px`, top: `${playerPos.y}px` }}
        animate={walkFrame === 1 ? { scaleY: [1, 0.9, 1.08, 1] } : { scaleY: [1, 1.03, 1] }}
        transition={{ duration: 0.5, ease: "easeOut" }}
      >
        <div
          className="sprite-body sprite-player"
          style={{
            backgroundImage: `url(${PLAYABLE_CHARACTER.sprite})`,
            backgroundPosition: `${-walkFrame * ENTITY_SIZE}px ${
              -FACING_ROW[playerFacing] * ENTITY_SIZE
            }px`,
          }}
        />
      </motion.div>
      {wildMonsters.map((m, idx) => (
        <div key={m.id} className="monster-sprite" style={{ left: `${m.x}px`, top: `${m.y}px` }}>
          <div
            className="sprite-body sprite-monster"
            style={{
              backgroundImage: `url(${m.sprite})`,
              backgroundPositionX: `${-monsterFrame * ENTITY_SIZE}px`,
              animationDelay: `${idx * 0.12}s`,
              animationDuration: `${0.85 + (idx % 5) * 0.1}s`,
            }}
          />
        </div>
      ))}

      <div className="game-layer game-layer--front" aria-hidden>
        {FRONT_LEAVES.map((leaf, idx) => (
          <span
            key={`front-leaf-${idx}`}
            className="game-front-leaf"
            style={
              {
                left: leaf.left,
                top: leaf.top,
                "--leaf-delay": `${leaf.delay}s`,
              } as CSSProperties
            }
          />
        ))}
      </div>
    </>
  );

  return (
    <>
      <div className="student-page-layout">
        <aside className="student-page-col student-page-col--side">
      <section className="page-card forest-hub-card">
        <div className="forest-ac-title" aria-hidden>
          <span className="forest-ac-title__tile forest-ac-title__tile--pink">숲</span>
          <span className="forest-ac-title__tile forest-ac-title__tile--blue">마</span>
          <span className="forest-ac-title__tile forest-ac-title__tile--mint">을</span>
        </div>
        <p className="forest-ac-tagline">수학과 함께하는 작은 마을이에요</p>

        <motion.div
          className="item-warehouse"
          aria-label="아이템 창고"
          initial={{ opacity: 0.92, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.3, ease: "easeOut" }}
        >
          <div className="item-warehouse__head">
            <span className="item-warehouse__icon" aria-hidden>
              📦
            </span>
            아이템 창고
          </div>
          <p className="item-warehouse__note">획득한 장비는 여기 칸에만 표시돼요. 캐릭터 스프라이트 위에는 얹지 않아요.</p>
          <div className="item-warehouse__grid">
            {Array.from({ length: ITEM_WAREHOUSE_SLOTS }, (_, i) => {
              const label = earnedItems[i];
              return (
                <div
                  key={`wh-${i}`}
                  className={`item-warehouse-slot${label ? " item-warehouse-slot--filled" : ""}`}
                >
                  {label ? (
                    <span className="item-warehouse-slot__text">{label}</span>
                  ) : (
                    <span className="item-warehouse-slot__empty">빈 칸</span>
                  )}
                </div>
              );
            })}
          </div>
          {earnedItems.length > ITEM_WAREHOUSE_SLOTS ? (
            <p className="item-warehouse__more">+{earnedItems.length - ITEM_WAREHOUSE_SLOTS}개 더 있어요</p>
          ) : null}
        </motion.div>

        {!joinedGroup ? (
          <div className="forest-gate-form">
            <label className="forest-gate-field">
              <span className="forest-gate-label">반코드</span>
              <input
                className="forest-gate-input forest-gate-input--code"
                value={classCode}
                onChange={(e) => setClassCode(e.target.value.replace(/\D/g, "").slice(0, 5))}
                placeholder="5자리"
                inputMode="numeric"
              />
            </label>
            <label className="forest-gate-field">
              <span className="forest-gate-label">내 접속 코드</span>
              <input
                className="forest-gate-input"
                value={studentLoginId}
                onChange={(e) => setStudentLoginId(e.target.value)}
                placeholder="예: 번호·이니셜 (다시 올 때 동일하게)"
                autoComplete="off"
                spellCheck={false}
                maxLength={48}
              />
            </label>
            <p className="forest-gate-field-hint" style={{ margin: "-4px 0 4px", fontSize: "0.85rem", color: "#64748b" }}>
              같은 코드로 들어오면 레벨·진행이 그대로 이어집니다. 잊어버리면 새 사람으로 시작해요.
            </p>
            <label className="forest-gate-field">
              <span className="forest-gate-label">닉네임</span>
              <input
                className="forest-gate-input"
                value={nickname}
                onChange={(e) => setNickname(e.target.value)}
                maxLength={80}
                placeholder="별명을 적어 주세요"
                autoComplete="nickname"
              />
            </label>
            <label className="forest-gate-field forest-gate-field--select">
              <span className="forest-gate-label">모둠</span>
              <select
                className="forest-gate-select"
                value={selectedGroup}
                onChange={(e) => setSelectedGroup(Number(e.target.value) as GroupId)}
              >
                <option value={1}>1모둠 ({counts[1]}명)</option>
                <option value={2}>2모둠 ({counts[2]}명)</option>
                <option value={3}>3모둠 ({counts[3]}명)</option>
                <option value={4}>4모둠 ({counts[4]}명)</option>
                <option value={5}>5모둠 ({counts[5]}명)</option>
              </select>
            </label>
          </div>
        ) : (
          <div className="forest-hub-status">
            <p className="forest-hub-status__line">
              <strong>{PLAYABLE_CHARACTER.name}</strong> · {joinedGroup}모둠 참가 중 · Lv{playerLevel}{" "}
              (차시 {lesson}) · HP {hp}
            </p>
            <button type="button" className="forest-hub-leave-btn" onClick={() => void handleLeave()}>
              모둠에서 나가기
            </button>
          </div>
        )}

        <details className="forest-prep-details">
          <summary>상세 상태 보기</summary>
          <div className="forest-prep-detail-grid">
            <p>
              성취수준:{" "}
              <span className="badge" style={{ backgroundColor: ACHIEVEMENT_COLORS[achievement] }}>
                {achievement}
              </span>
            </p>
            <p>
              레벨 성취율: {progressPercent}% ({levelCorrectCount}/15)
            </p>
            <p>최근 정답률: {recentAccuracy}%</p>
            <p>캐릭터 외형 단계: {appearanceTier}단계</p>
          </div>
        </details>
        {message ? <p className="forest-prep-msg">{message}</p> : null}
        {!joinedGroup ? (
          <p className="forest-ac-hint">
            오른쪽 숲 미리보기에 포커스 후 <strong>Enter</strong>로도 입장할 수 있어요.
          </p>
        ) : null}
      </section>

      <section className="page-card student-summary-card">
        <h3>활동 요약</h3>
        <p className="student-summary-meta">
          총 활동 {formatDuration(elapsedSec)} · 시도 {totalAttempts} · 정답 {totalCorrect} · 정답률{" "}
          {recentAccuracy}%
        </p>
        <table className="student-table student-summary-table">
          <thead>
            <tr>
              <th>레벨</th>
              <th>차시</th>
              <th>정답</th>
              <th>오답</th>
            </tr>
          </thead>
          <tbody>
            {[1, 2, 3, 4, 5, 6].map((level) => (
              <tr key={level}>
                <td>{level}</td>
                <td>{getLessonByLevel(level)}</td>
                <td>{levelStats[level].correct}</td>
                <td>{levelStats[level].wrong}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      {isCleared ? (
        <section className="page-card student-clear-card">
          <h3>만렙 종료</h3>
          <p>
            총 풀이 {totalAttempts} / 정답 {totalCorrect} / 오답 {totalWrong} · {formatDuration(elapsedSec)}
          </p>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 8 }}>
            <button
              type="button"
              disabled={aiFinalLoading}
              onClick={async () => {
                try {
                  setAiFinalLoading(true);
                  setAiFinalError("");
                  const report = await generateAiFinalReport({
                    studentName: nickname.trim() || "학생",
                    level: playerLevel,
                    elapsedSec,
                    totalAttempts,
                    totalCorrect,
                    totalWrong,
                    accuracy: recentAccuracy,
                    earnedItems,
                    levelStats: Object.fromEntries(
                      Object.entries(levelStats).map(([k, v]) => [k, { correct: v.correct, wrong: v.wrong }]),
                    ),
                  });
                  setAiFinalReport(report);
                } catch (error) {
                  setAiFinalError(
                    error instanceof Error ? error.message : "AI 최종 보고서 생성에 실패했습니다.",
                  );
                } finally {
                  setAiFinalLoading(false);
                }
              }}
            >
              {aiFinalLoading ? "AI 보고서 생성 중..." : "AI 최종 보고서 만들기"}
            </button>
          </div>
          {aiFinalError ? <p style={{ color: "#b91c1c", marginTop: 8 }}>{aiFinalError}</p> : null}
          {aiFinalReport ? (
            <div style={{ marginTop: 10, borderTop: "1px solid #dde7c8", paddingTop: 10 }}>
              <h4 style={{ margin: "0 0 6px" }}>{aiFinalReport.title}</h4>
              <p>{aiFinalReport.overview}</p>
              <p>
                <strong>성장 포인트:</strong> {aiFinalReport.achievementHighlights.join(" / ")}
              </p>
              <p>
                <strong>다음 목표:</strong> {aiFinalReport.nextGoals.join(" / ")}
              </p>
              <p>
                <strong>가정 안내:</strong> {aiFinalReport.parentGuide}
              </p>
              <div style={{ marginTop: 10 }}>
                <p style={{ margin: "0 0 6px" }}>
                  <strong>{aiFinalReport.finalCharacter.title}</strong>
                </p>
                <p style={{ margin: "0 0 8px" }}>{aiFinalReport.finalCharacter.description}</p>
                <img
                  src={`data:image/svg+xml;utf8,${encodeURIComponent(aiFinalReport.finalCharacter.svg)}`}
                  alt="AI 최종 캐릭터"
                  style={{
                    width: 220,
                    height: 220,
                    borderRadius: 12,
                    border: "1px solid #cfe0b0",
                    background: "#fff",
                  }}
                />
              </div>
            </div>
          ) : null}
        </section>
      ) : null}
      </aside>

        <div className="student-page-col student-page-col--play" role="main">
          <section
            className={`page-card student-game-card${joinedGroup ? " student-game-card--with-ranking" : ""}`}
          >
            <div className="student-play-viewport">
        <div className="game-section-wrap">
          <div className="game-section-main">
            <h3>곱셈나눗셈 RPG</h3>
            {!joinedGroup ? (
              <div className="game-preview-shell">
                <div
                  ref={playfieldRef}
                  tabIndex={0}
                  role="application"
                  aria-label="곱셈나눗셈 RPG 미리보기"
                  className="game-world game-world--preview"
                  onPointerDown={(e) => {
                    (e.currentTarget as HTMLDivElement).focus({ preventScroll: true });
                  }}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter") return;
                    e.preventDefault();
                    void handleJoin();
                  }}
                >
                  {forestScene}
                </div>
                <div className="ac-enter-dock">
                  <button
                    type="button"
                    className="ac-enter-btn"
                    onClick={() => void handleJoin()}
                    disabled={!canAttemptJoin}
                  >
                    <span className="ac-enter-btn__key" aria-hidden>
                      ⏎
                    </span>
                    <span className="ac-enter-btn__label">를 눌러 숲으로 입장</span>
                  </button>
                  <p className="ac-enter-sub">반코드·내 접속 코드·닉네임을 입력한 뒤 눌러 주세요</p>
                </div>
              </div>
            ) : (
            <div className="party-layout party-layout--solo">
              {partySize >= 2 ? (
                <div className="party-roster" aria-label="모둠 인원">
                  <div className="party-roster-row">
                    <span className="party-roster-label">모둠</span>
                    {displayMembers.map((m) => (
                      <span
                        key={m.userId}
                        className={
                          m.userId === sessionUserId
                            ? "party-roster-chip party-roster-chip--me"
                            : "party-roster-chip"
                        }
                      >
                        {m.userName}
                        {m.userId === sessionUserId ? " · 조작 중" : ""}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}
              <div className="party-slot party-slot--me">
                <div className="party-slot-head">
                  <span className="party-slot-badge">나</span>
                  <span className="party-slot-name">
                    {displayMembers.find((m) => m.userId === sessionUserId)?.userName?.trim() ||
                      nickname.trim() ||
                      "나"}
                  </span>
                </div>
                <div className="party-game-scale party-game-scale--solo">
                  <div
                    ref={playfieldRef}
                    tabIndex={0}
                    role="application"
                    aria-label="곱셈나눗셈 RPG 플레이 영역"
                    className="game-world game-world--solo"
                    onPointerDown={(e) => {
                      (e.currentTarget as HTMLDivElement).focus({ preventScroll: true });
                    }}
                  >
                    {forestScene}
                  </div>
                </div>
                <div className="forest-controls" role="group" aria-label="캐릭터 이동">
                  {([
                    ["ArrowLeft", "왼쪽으로", "←"],
                    ["ArrowUp", "위로", "↑"],
                    ["ArrowDown", "아래로", "↓"],
                    ["ArrowRight", "오른쪽으로", "→"],
                  ] as const).map(([code, label, arrow]) => (
                    <button
                      key={code}
                      type="button"
                      aria-label={`${label} 이동`}
                      data-move={code}
                      disabled={!!currentQuestion || !!celebrationModal || isCleared}
                      onPointerDown={(event) => {
                        if (!event.isPrimary || event.button !== 0) return;
                        event.currentTarget.setPointerCapture(event.pointerId);
                        setHeldDirection(code);
                        tryMove(code);
                      }}
                      onLostPointerCapture={() => setHeldDirection(null)}
                      onClick={(event) => { if (event.detail === 0) tryMove(code); }}
                    >
                      {arrow}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}
          </div>
        </div>
            </div>
            {joinedGroup ? (
              <motion.aside
                className={`live-ranking-panel live-ranking-panel--dock${
                  rankingScope === "allGroups" ? " live-ranking-panel--by-groups" : ""
                }`}
                aria-label="실시간 전체 점수 랭킹"
                initial={{ opacity: 0.9, x: 12 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{ duration: 0.32, ease: "easeOut" }}
              >
                <div className="live-ranking-head">실시간 랭킹</div>
                <div className="live-ranking-scopes" aria-label="랭킹 범위">
                  <button
                    type="button"
                    className={rankingScope === "myGroup" ? "active" : ""}
                    onClick={() => setRankingScope("myGroup")}
                    disabled={!joinedGroup}
                  >
                    모둠 내 개인
                  </button>
                  <button
                    type="button"
                    className={rankingScope === "allGroups" ? "active" : ""}
                    onClick={() => setRankingScope("allGroups")}
                  >
                    모둠 대항
                  </button>
                  <button
                    type="button"
                    className={rankingScope === "class" ? "active" : ""}
                    onClick={() => setRankingScope("class")}
                  >
                    반 전체 개인
                  </button>
                </div>
                <p className="live-ranking-sub">{rankingSubLine}</p>
                {rankingScope === "allGroups" ? (
                  <div className="live-ranking-by-groups" aria-label="모둠 대항 랭킹">
                    {groupRankingRows.map((row, idx) => (
                      <section key={row.groupId} className="live-ranking-mini">
                        <p className="live-ranking-mini__title">
                          {idx < 3 ? (
                            <span
                              className={`rank-medal rank-medal--${
                                idx === 0 ? "gold" : idx === 1 ? "silver" : "bronze"
                              }`}
                            >
                              {idx === 0 ? "금" : idx === 1 ? "은" : "동"}
                            </span>
                          ) : null}{" "}
                          #{idx + 1} · {row.groupId}모둠
                        </p>
                        {row.memberCount === 0 ? (
                          <p className="live-ranking-mini__empty">아직 참여 학생 없음</p>
                        ) : (
                          <ol className="live-ranking-list live-ranking-list--compact">
                            <li>
                              <span className="rank-num">·</span>
                              <span className="rank-name">평균 정답률</span>
                              <span className="rank-pct">{row.avgAccuracy}%</span>
                              <span className="rank-meta">팀</span>
                            </li>
                            <li>
                              <span className="rank-num">·</span>
                              <span className="rank-name">평균 점수</span>
                              <span className="rank-pct">{row.avgScore}</span>
                              <span className="rank-meta">점</span>
                            </li>
                            <li>
                              <span className="rank-num">·</span>
                              <span className="rank-name">참여 인원</span>
                              <span className="rank-pct">{row.memberCount}명</span>
                              <span className="rank-meta">참여</span>
                            </li>
                            <li>
                              <span className="rank-num">·</span>
                              <span className="rank-name">접속 인원</span>
                              <span className="rank-pct">{row.onlineCount}명</span>
                              <span className="rank-meta">실시간</span>
                            </li>
                          </ol>
                        )}
                      </section>
                    ))}
                  </div>
                ) : (
                  <ol className="live-ranking-list live-ranking-list--dock-wide">
                    {rankingRows.length === 0 ? (
                      <li className="live-ranking-empty">아직 순위가 없어요.</li>
                    ) : (
                      rankingRows.map((row, idx) => (
                        <li
                          key={row.userId}
                          className={row.userId === sessionUserId ? "is-me" : undefined}
                        >
                          <span className="rank-num">{idx + 1}</span>
                          <span className="rank-name">{row.name}</span>
                          <span className="rank-pct">{row.totalScore}점</span>
                          <span className="rank-meta" title={row.online ? "접속 중" : "오프라인"}>
                            {row.groupId == null ? "미참가" : `${row.groupId}모둠`}{" "}
                            {row.online ? "●" : "○"}
                          </span>
                        </li>
                      ))
                    )}
                  </ol>
                )}
                <details className="game-help-details game-help-details--in-ranking">
                  <summary>조작 안내</summary>
                  <NpcBubble speaker="콩돌">
                    키보드 방향키나 WASD로 걸어 보세요. 터치 화면에서는 숲 아래 화살표를 누르면 돼요.
                    몬스터를 만나면 전투가 시작돼요!
                  </NpcBubble>
                </details>
              </motion.aside>
            ) : null}
        {currentQuestion ? (
          <div className="battle-overlay" role="presentation">
            <div className="battle-dialog battle-dialog--center" role="dialog" aria-modal="true">
              <p className="battle-achievement">
                학습 목표{" "}
                <strong>
                  {STUDENT_ACHIEVEMENT_LABEL[currentQuestion.achievementStandard] ??
                    "현재 문제의 학습 목표를 확인해요"}
                </strong>
                {currentQuestion.questionKind && currentQuestion.questionKind !== "computation"
                  ? ` · ${
                      currentQuestion.questionKind === "estimate"
                        ? "어림"
                        : currentQuestion.questionKind === "principle"
                          ? "원리"
                          : ""
                    }`
                  : null}
              </p>
              {currentQuestion.situation ? (
                <p className="battle-situation">{currentQuestion.situation}</p>
              ) : null}
              <p className="battle-question-text">
                [{currentQuestion.type === "objective" ? "객관식" : "주관식"}] {currentQuestion.prompt}
              </p>
              {currentQuestion.type === "objective" ? (
                <div className="battle-actions battle-actions--objective">
                  {(currentQuestion.choices ?? []).map((choice) => (
                    <button key={choice} type="button" onClick={() => handleAnswer(choice)}>
                      {choice}
                    </button>
                  ))}
                </div>
              ) : (
                <div className="battle-actions battle-actions--subjective">
                  <input
                    value={subjectiveAnswer}
                    onChange={(e) => setSubjectiveAnswer(e.target.value)}
                    placeholder={
                      currentQuestion.level === 6 ? "예: 12 ... 3 (몫 ... 나머지)" : "정답 입력"
                    }
                    style={{ padding: "10px 12px", borderRadius: 12 }}
                  />
                  <button type="button" onClick={() => handleAnswer(subjectiveAnswer)}>
                    제출
                  </button>
                </div>
              )}
            </div>
          </div>
        ) : null}
        {celebrationModal ? (
          <div
            className="celebration-overlay"
            role="dialog"
            aria-modal="true"
            aria-labelledby="celebration-title"
          >
            <div className="celebration-dialog">
              <h3 id="celebration-title" className="celebration-dialog__title">
                {celebrationModal.variant === "grand"
                  ? "만렙 달성! 정말 수고했어요"
                  : `레벨 ${celebrationModal.clearedLevel} 완료! 수고했어요`}
              </h3>
              <p className="celebration-dialog__sub">
                {celebrationModal.variant === "grand"
                  ? "6단계 학습 목표를 모두 마쳤어요."
                  : `이제 레벨 ${celebrationModal.clearedLevel + 1}(차시 ${getLessonByLevel(celebrationModal.clearedLevel + 1)})로 이어가요.`}
              </p>
              <div className="celebration-dialog__stats" role="group" aria-label="이번 단계 결과">
                <p>
                  <strong>이번 단계 풀이</strong> · 총 {celebrationModal.total}문제 중 정답{" "}
                  {celebrationModal.correct} · 오답 {celebrationModal.wrong}
                </p>
                <p className="celebration-dialog__praise">{celebrationModal.praise}</p>
              </div>
              <div className="celebration-dialog__standard" role="group" aria-label="성취기준 안내">
                <p className="celebration-dialog__standard-head">관련 성취기준</p>
                <p>
                  <strong>{celebrationModal.standardCode}</strong> — {celebrationModal.standardGuide}
                </p>
              </div>
              <div className="celebration-dialog__achievement" role="group" aria-label="성취수준 안내">
                <p className="celebration-dialog__achievement-head">이번 단계 성취수준</p>
                <p>
                  <strong>{celebrationModal.achievementTitle}</strong>
                </p>
                <p className="celebration-dialog__achievement-desc">{celebrationModal.achievementDesc}</p>
              </div>
              <button
                type="button"
                className="celebration-dialog__ok"
                onClick={() => {
                  celebrationOpenRef.current = false;
                  setCelebrationModal(null);
                }}
              >
                확인
              </button>
            </div>
          </div>
        ) : null}
        {isCleared ? <p>축하합니다! 만렙 달성으로 게임이 종료되었습니다.</p> : null}
        {battleFeedback ? (
          <p
            className={`battle-feedback${
              battleFeedback.startsWith("오답") ? " battle-feedback--wrong" : " battle-feedback--correct"
            }`}
          >
            {battleFeedback}
          </p>
        ) : null}
          </section>
        </div>
      </div>

      <div className="toast-stack">
        {toasts.map((toast) => (
          <CuteToast key={toast.id} message={toast.message} tone={toast.tone} />
        ))}
      </div>
    </>
  );
}
