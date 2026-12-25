import {budgetedValue} from '../subscriptionBudget';
import {
  get,
  
  ref,
  runTransaction,
  update,
  query, orderByChild, equalTo, limitToLast,
  type DataSnapshot,
  type Unsubscribe,
} from "firebase/database";
import { getAchievementByLevel } from "../config/achievement";
import { realtimeDb } from "../config/firebase";
import type { ActivityLog, GroupId, StudentStatus } from "../types/game";

const CLASS_CODE_REGEX = /^\d{5}$/;

export function isValidClassCode(code: string) {
  return CLASS_CODE_REGEX.test(code);
}

function randomClassCode() {
  return String(Math.floor(Math.random() * 100000)).padStart(5, "0");
}

export async function getTeacherClassCode(teacherUid: string) {
  const snap = await get(ref(realtimeDb, `teachers/${teacherUid}/classCode`));
  return snap.exists() ? (snap.val() as string) : null;
}

export async function createTeacherClassCode(teacherUid: string, teacherEmail: string) {
  const previous = await getTeacherClassCode(teacherUid);
  for (let i = 0; i < 30; i += 1) {
    const code = randomClassCode();
    const codeRef = ref(realtimeDb, `classrooms/${code}`);
    const tx = await runTransaction(codeRef, (current) => {
      if (current) return;
      return {
        teacherUid,
        teacherEmail,
        active: true,
        createdAt: Date.now(),
      };
    });
    if (tx.committed) {
      if (previous) {
        await update(ref(realtimeDb, `classrooms/${previous}`), {
          active: false,
          disabledAt: Date.now(),
        });
      }
      await update(ref(realtimeDb, `teachers/${teacherUid}`), {
        classCode: code,
        updatedAt: Date.now(),
      });
      return code;
    }
  }
  throw new Error("반코드 생성에 실패했습니다. 다시 시도해 주세요.");
}

export async function ensureTeacherClassCode(teacherUid: string, teacherEmail: string) {
  const existing = await getTeacherClassCode(teacherUid);
  if (existing) {
    const classroomSnap = await get(ref(realtimeDb, `classrooms/${existing}`));
    if (classroomSnap.exists() && classroomSnap.val()?.active !== false) {
      return existing;
    }
  }
  return createTeacherClassCode(teacherUid, teacherEmail);
}

export async function classCodeExists(classCode: string) {
  if (!isValidClassCode(classCode)) return false;
  const snap = await get(ref(realtimeDb, `classrooms/${classCode}`));
  if (!snap.exists()) return false;
  return snap.val()?.active !== false;
}

/** RTDB `groupId`가 null·빈값이면 모둠 미참가 (`?? 1`이면 퇴장 후에도 1모둠로 잘못 표시됨) */
function parseStudentGroupId(raw: unknown): GroupId | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > 5) return null;
  return n as GroupId;
}

function toStudentStatus(userId: string, value: any): StudentStatus {
  const level = Number(value?.level ?? 1);
  return {
    id: userId,
    name: String(value?.name ?? "학생"),
    groupId: parseStudentGroupId(value?.groupId),
    level,
    levelProgress: Number(value?.levelProgress ?? 0),
    recentAccuracy: Number(value?.recentAccuracy ?? 0),
    wrongStreak: Number(value?.wrongStreak ?? 0),
    hp: Number(value?.hp ?? 100),
    appearanceTier: Number(value?.appearanceTier ?? 1),
    earnedItems: Array.isArray(value?.earnedItems)
      ? value.earnedItems.map((item: unknown) => String(item))
      : [],
    achievement: getAchievementByLevel(level),
    online: Boolean(value?.online),
  };
}

const classLimit = 120;
const groups: GroupId[] = [1,2,3,4,5];
const logLimit = 1000;
const byClass = (path:string,code:string,limit:number) => {
  if (!isValidClassCode(code)) throw new Error("반코드를 확인해 주세요.");
  return query(ref(realtimeDb,path),orderByChild("classCode"),equalTo(code),limitToLast(limit));
};

function observeStudents(classCode:string, read:(snapshot:DataSnapshot)=>void, fail:()=>void) {
  return budgetedValue(byClass("students",classCode,classLimit+1), snapshot=>{
    if (snapshot.size>classLimit) { fail(); return; }
    read(snapshot);
  },fail);
}

export function subscribeStudentsByClassCode(
  classCode:string,
  callback:(students:StudentStatus[])=>void,
  failed:()=>void=()=>{},
):Unsubscribe {
  return observeStudents(classCode, snapshot=>{
    const raw = snapshot.val() ?? {};
    callback(Object.entries(raw).filter(([,v])=>(v as {classCode?:string})?.classCode===classCode)
      .map(([id,data])=>toStudentStatus(id,data)));
  },()=>{callback([]);failed();});
}

/** 같은 반·해당 게임 레벨에 머문 학생만 모아, 성취율(levelProgress) 순으로 정렬한 실시간 랭킹 */
export type LevelRankingEntry = {
  userId: string;
  name: string;
  levelProgress: number;
  recentAccuracy: number;
  totalAttempts: number;
  totalCorrect: number;
  totalScore: number;
  groupId: GroupId | null;
  online: boolean;
};

const RANKING_TOP_N = 8;

type RankingStudentRecord = {
  classCode?: unknown;
  level?: unknown;
  levelProgress?: unknown;
  totalCorrect?: unknown;
  totalAttempts?: unknown;
  name?: unknown;
  recentAccuracy?: unknown;
  groupId?: unknown;
  online?: unknown;
};

function emptyPerGroupRankings(): Record<GroupId, LevelRankingEntry[]> {
  return { 1: [], 2: [], 3: [], 4: [], 5: [] };
}

/** 반 전체 상위 + 레벨별 모둠(1~5) 내부 상위 */
export type LiveRankingsBundle = {
  classOverall: LevelRankingEntry[];
  perGroupOverall: Record<GroupId, LevelRankingEntry[]>;
};

export function emptyLiveRankingsBundle(): LiveRankingsBundle {
  return {
    classOverall: [],
    perGroupOverall: emptyPerGroupRankings(),
  };
}

function sortRankingEntries(
  entries: LevelRankingEntry[],
  raw: Record<string, unknown>,
): LevelRankingEntry[] {
  return [...entries]
    .map((entry) => ({
      entry,
      t: Number((raw[entry.userId] as { updatedAt?: number })?.updatedAt ?? 0),
    }))
    .sort((a, b) => {
      if (b.entry.totalScore !== a.entry.totalScore) {
        return b.entry.totalScore - a.entry.totalScore;
      }
      if (b.entry.recentAccuracy !== a.entry.recentAccuracy) {
        return b.entry.recentAccuracy - a.entry.recentAccuracy;
      }
      if (b.entry.levelProgress !== a.entry.levelProgress) {
        return b.entry.levelProgress - a.entry.levelProgress;
      }
      return b.t - a.t;
    })
    .map(({ entry }) => entry);
}

export function subscribeOverallRankingsByClassCode(
  classCode: string,
  callback: (bundle: LiveRankingsBundle) => void,
  failed:()=>void=()=>{},
): Unsubscribe {
  return observeStudents(classCode, (snapshot) => {
    const raw = snapshot.val() ?? {};
    const entries: LevelRankingEntry[] = [];
    for (const [userId, value] of Object.entries(raw)) {
      const v = value as RankingStudentRecord;
      if (String(v?.classCode ?? "") !== classCode) continue;
      const level = Number(v?.level ?? 1);
      if (level < 1 || level > 6) continue;
      const levelProgress = Number(v?.levelProgress ?? 0);
      const fallbackScore = Math.max(
        0,
        Math.round((Math.max(1, level) - 1) * 15 + (Math.max(0, levelProgress) / 100) * 15),
      );
      const totalCorrect = Number(v?.totalCorrect ?? fallbackScore);
      const totalAttempts = Number(v?.totalAttempts ?? totalCorrect);
      entries.push({
        userId,
        name: String(v?.name ?? "학생"),
        levelProgress,
        recentAccuracy: Number(v?.recentAccuracy ?? 0),
        totalAttempts,
        totalCorrect,
        totalScore: totalCorrect,
        groupId: parseStudentGroupId(v?.groupId),
        online: Boolean(v?.online),
      });
    }
    const sorted = sortRankingEntries(entries, raw);
    const perGroupOverall = emptyPerGroupRankings();
    for (const gid of [1, 2, 3, 4, 5] as GroupId[]) {
      perGroupOverall[gid] = sorted.filter((e) => e.groupId === gid).slice(0, RANKING_TOP_N);
    }
    callback({ classOverall: sorted.slice(0, RANKING_TOP_N), perGroupOverall });
  },()=>{callback(emptyLiveRankingsBundle());failed();});
}

function toActivityLog(groupId: GroupId, id: string, value: any): ActivityLog {
  const extra =
    value && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value).filter(
            ([key]) =>
              !["type", "userId", "userName", "classCode", "groupId", "at"].includes(
                key,
              ),
          ),
        )
      : undefined;
  return {
    id,
    type: String(value?.type ?? "UNKNOWN"),
    userId: String(value?.userId ?? ""),
    userName: String(value?.userName ?? "학생"),
    classCode: String(value?.classCode ?? ""),
    groupId,
    at: Number(value?.at ?? 0),
    extra: extra && Object.keys(extra).length > 0 ? extra : undefined,
  };
}

/** 반코드에 해당하는 활동로그 전부 (시간 내림차순). 실시간 구독·일괄 내보내기 공통 */
export function collectActivityLogsForClass(raw: unknown, classCode: string): ActivityLog[] {
  const root = (raw ?? {}) as Record<string, Record<string, unknown>>;
  const merged: ActivityLog[] = [];
  [1, 2, 3, 4, 5].forEach((groupNum) => {
    const groupLogs = root[String(groupNum)] ?? {};
    Object.entries(groupLogs).forEach(([id, value]) => {
      const item = toActivityLog(groupNum as GroupId, id, value);
      if (item.classCode === classCode) {
        merged.push(item);
      }
    });
  });
  merged.sort((a, b) => b.at - a.at);
  return merged;
}

/** 보고서와 초기화에만 전체 기록이 필요하다. 일부만 읽고 전체로 오인하지 않도록 검사한다. */
export async function fetchAllActivityLogsForClass(classCode:string):Promise<ActivityLog[]> {
  const rows=await Promise.all(groups.map(async gid=>{
    const snapshot=await get(byClass(`activityLogs/${gid}`,classCode,logLimit+1));
    if (snapshot.size>logLimit) throw new Error("한 모둠에 기록이 1,000건을 넘었습니다. 일부만 처리하지 않도록 작업을 멈췄습니다.");
    return [gid,snapshot.val()];
  }));
  return collectActivityLogsForClass(Object.fromEntries(rows),classCode);
}

export function subscribeActivityLogsByClassCode(classCode:string,callback:(logs:ActivityLog[])=>void,failed:()=>void=()=>{}):Unsubscribe {
  const live: Record<number,unknown>={};
  let denied=false;
  const stops=groups.map(gid=>budgetedValue(byClass(`activityLogs/${gid}`,classCode,50),snap=>{
    if(denied)return;
    live[gid]=snap.val();
    if(Object.keys(live).length===groups.length)callback(collectActivityLogsForClass(live,classCode).slice(0,50));
  },()=>{
    if(denied)return;
    denied=true; callback([]);failed();
    queueMicrotask(()=>stops.forEach(stop=>stop()));
  }));
  return ()=>{denied=true;stops.forEach(stop=>stop());};
}

// Read and validate both result sets before one all-or-nothing multi-location update.
async function clearClass(classCode:string,selection?:Set<string>){
  const students=await get(byClass("students",classCode,classLimit+1));
  if(students.size>classLimit)throw new Error("반 명단이 120명을 넘었습니다. 삭제하지 않았습니다.");
  const logs=await fetchAllActivityLogsForClass(classCode);
  const changes:Record<string,null>={};
  let deletedStudents=0,removedLogs=0;
  students.forEach(student=>{
    const value=student.val(),id=student.key;
    if(!id||value?.classCode!==classCode||(selection&&!selection.has(id)))return;
    changes[`students/${id}`]=null;
    const group=parseStudentGroupId(value.groupId);
    if(group)changes[`groups/${group}/members/${id}`]=null;
    deletedStudents++;
  });
  for(const log of logs){
    if(selection&&!selection.has(log.userId))continue;
    changes[`activityLogs/${log.groupId}/${log.id}`]=null;
    removedLogs++;
  }
  if(Object.keys(changes).length)await update(ref(realtimeDb),changes);
  return {deletedStudents,removedLogs};
}

export async function resetClassProgressAndActivity(classCode:string){
  const {deletedStudents:removedStudents,removedLogs}=await clearClass(classCode);
  return {removedStudents,removedLogs};
}
export async function deleteStudentsFromClass(classCode:string,studentUserIds:string[]){
  const selected=new Set(studentUserIds.map(id=>id.trim()).filter(Boolean));
  return selected.size?clearClass(classCode,selected):{deletedStudents:0,removedLogs:0};
}
