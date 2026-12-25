import {budgetedValue} from '../subscriptionBudget';
import {
  get,
  
  push,
  ref,
  orderByChild, equalTo, query, limitToLast,
  set,
  update,
  type Database,
} from "firebase/database";
import type { GroupId } from "../types/game";
import { realtimeDb } from "../config/firebase";

export interface GroupSessionInfo {
  userId: string;
  userName: string;
  classCode: string;
  groupId: GroupId;
  joinedAt: number;
}

interface ActivityLogPayload {
  type: string;
  userId: string;
  userName: string;
  classCode: string;
  groupId: GroupId;
  at?: number;
  extra?: Record<string, unknown>;
}

export interface PersistedStudentState {
  level?: number;
  levelProgress?: number;
  recentAccuracy?: number;
  totalAttempts?: number;
  totalCorrect?: number;
  wrongStreak?: number;
  hp?: number;
  appearanceTier?: number;
  earnedItems?: string[];
}

function memberRef(db: Database, groupId: GroupId, userId: string) {
  return ref(db, `groups/${groupId}/members/${userId}`);
}

function normalizeClassCode(value: unknown): string {
  return String(value ?? "").trim();
}

async function pushActivityLog(payload: ActivityLogPayload) {
  const eventRef = push(ref(realtimeDb, `activityLogs/${payload.groupId}`));
  await set(eventRef, {
    type: payload.type,
    userId: payload.userId,
    userName: payload.userName,
    classCode: payload.classCode,
    groupId: payload.groupId,
    at: payload.at ?? Date.now(),
    ...(payload.extra ?? {}),
  });
}

export async function joinGroup(groupId:GroupId,userId:string,userName:string,classCode:string) {
  const joinedAt=Date.now();
  const session:GroupSessionInfo={userId,userName,classCode,groupId,joinedAt};
  const existing=(await get(ref(realtimeDb,`students/${userId}`))).val();
  if(existing?.classCode && existing.classCode!==classCode)throw new Error("다른 반에서 사용 중인 접속 코드예요. 내 반에서 쓸 새 코드를 정해 주세요.");
  const changes:Record<string,unknown>={
    [`groups/${groupId}/members/${userId}`]:session,
    [`students/${userId}/userId`]:userId,
    [`students/${userId}/name`]:userName,
    [`students/${userId}/classCode`]:classCode,
    [`students/${userId}/groupId`]:groupId,
    [`students/${userId}/online`]:true,
    [`students/${userId}/updatedAt`]:joinedAt,
    [`activityLogs/${groupId}/${push(ref(realtimeDb,`activityLogs/${groupId}`)).key}`]:
      {type:"JOIN_GROUP",userId,userName,classCode,groupId,at:joinedAt},
  };
  const previous=Number(existing?.groupId);
  if(Number.isInteger(previous)&&previous>=1&&previous<=5&&previous!==groupId)
    changes[`groups/${previous}/members/${userId}`]=null;
  await update(ref(realtimeDb),changes);
  return existing ? parseStudentState(existing) : null;
}

export async function leaveGroup(groupId:GroupId,userId:string,userName:string) {
  const current=(await get(ref(realtimeDb,`students/${userId}`))).val();
  if(!current||Number(current.groupId)!==groupId)return;
  const classCode=String(current.classCode||"");
  const at=Date.now();
  await update(ref(realtimeDb),{
    [`groups/${groupId}/members/${userId}`]:null,
    [`students/${userId}/groupId`]:null,
    [`students/${userId}/online`]:false,
    [`students/${userId}/updatedAt`]:at,
    [`activityLogs/${groupId}/${push(ref(realtimeDb,`activityLogs/${groupId}`)).key}`]:
      {type:"LEAVE_GROUP",userId,userName,classCode,groupId,at}
  });
}

export async function getStudentState(userId: string): Promise<PersistedStudentState | null> {
  const snapshot = await get(ref(realtimeDb, `students/${userId}`));
  if (!snapshot.exists()) return null;
  return parseStudentState(snapshot.val() ?? {});
}

function parseStudentState(value:Record<string,unknown>):PersistedStudentState {
  const level = Number(value.level ?? 1);
  const levelProgress = Number(value.levelProgress ?? 0);
  const fallbackCorrect = Math.max(
    0,
    Math.round((Math.max(1, level) - 1) * 15 + (Math.max(0, levelProgress) / 100) * 15),
  );
  const totalCorrect = Number(value.totalCorrect ?? fallbackCorrect);
  const recentAccuracy = Number(value.recentAccuracy ?? 0);
  const fallbackAttempts =
    recentAccuracy > 0 ? Math.max(totalCorrect, Math.round((totalCorrect * 100) / recentAccuracy)) : totalCorrect;
  return {
    level,
    levelProgress,
    recentAccuracy,
    totalAttempts: Number(value.totalAttempts ?? fallbackAttempts),
    totalCorrect,
    wrongStreak: Number(value.wrongStreak ?? 0),
    hp: Number(value.hp ?? 100),
    appearanceTier: Number(value.appearanceTier ?? 1),
    earnedItems: Array.isArray(value.earnedItems)
      ? value.earnedItems.map((item: unknown) => String(item))
      : [],
  };
}

// Count only this class's members. onlineCount was shared by every class and
// required an additional full member read plus a write on every join and leave.
function membersIn(groupId:GroupId,classCode:string) {
  return query(ref(realtimeDb,`groups/${groupId}/members`),orderByChild("classCode"),equalTo(classCode),limitToLast(121));
}

export function subscribeGroupCounts(
  classCode:string,
  callback:(counts:Record<number,number>)=>void,
  failed:()=>void=()=>{},
) {
  const counts:Record<number,number>={1:0,2:0,3:0,4:0,5:0};
  let closed=false;
  const fail=()=>{
    if(closed)return;
    closed=true;
    callback({1:0,2:0,3:0,4:0,5:0});
    failed();
    queueMicrotask(()=>stops.forEach(stop=>stop()));
  };
  const stops=([1,2,3,4,5] as GroupId[]).map(gid=>budgetedValue(membersIn(gid,classCode),snap=>{
    if(closed)return;
    if(snap.size>120)return fail();
    counts[gid]=snap.size;
    callback({...counts});
  },fail));
  return ()=>{closed=true;stops.forEach(stop=>stop());};
}

export type GroupMemberSummary = {
  userId: string;
  userName: string;
  joinedAt: number;
};

/** 같은 모둠에 입장한 멤버 목록 (입장 순) */
export function subscribeGroupMembers(
  groupId: GroupId,
  classCode: string,
  callback: (members: GroupMemberSummary[]) => void,
  failed:()=>void=()=>{},
) {
  const membersRoot = membersIn(groupId,classCode);
  return budgetedValue(membersRoot, (snapshot) => {
    if(snapshot.size>120){callback([]);failed();return;}
    const raw = snapshot.val() ?? {};
    const list: GroupMemberSummary[] = Object.entries(raw).map(([userId, value]) => {
      const v = value as { userName?: string; joinedAt?: number; classCode?: string };
      if (normalizeClassCode(v?.classCode) !== normalizeClassCode(classCode)) return null;
      return {
        userId,
        userName: String(v?.userName ?? "학생"),
        joinedAt: Number(v?.joinedAt ?? 0),
      };
    }).filter((entry): entry is GroupMemberSummary => entry != null);
    list.sort((a, b) => a.joinedAt - b.joinedAt);
    callback(list);
  },()=>{callback([]);failed();});
}

export async function syncStudentBattleState(input: {
  userId: string;
  userName: string;
  classCode: string;
  groupId: GroupId;
  level: number;
  levelProgress: number;
  recentAccuracy: number;
  totalAttempts: number;
  totalCorrect: number;
  wrongStreak: number;
  hp: number;
  appearanceTier: number;
  earnedItems: string[];
}) {
  // 관리자가 모둠/학생을 삭제한 뒤에는 학생 상태를 다시 생성하지 않도록 가드
  const memberSnapshot = await get(memberRef(realtimeDb, input.groupId, input.userId));
  if (!memberSnapshot.exists()) return;
  const memberClassCode = String((memberSnapshot.val() as { classCode?: string })?.classCode ?? "");
  if (memberClassCode && memberClassCode !== input.classCode) return;

  await update(ref(realtimeDb, `students/${input.userId}`), {
    userId: input.userId,
    name: input.userName,
    classCode: input.classCode,
    groupId: input.groupId,
    level: input.level,
    levelProgress: input.levelProgress,
    recentAccuracy: input.recentAccuracy,
    totalAttempts: input.totalAttempts,
    totalCorrect: input.totalCorrect,
    wrongStreak: input.wrongStreak,
    hp: input.hp,
    appearanceTier: input.appearanceTier,
    earnedItems: input.earnedItems,
    online: true,
    updatedAt: Date.now(),
  });
}

export async function logBattleEvent(input: {
  type: "BATTLE_CORRECT" | "BATTLE_WRONG" | "LEVEL_UP" | "LEVEL_DOWN" | "GAME_CLEAR";
  userId: string;
  userName: string;
  classCode: string;
  groupId: GroupId;
  extra?: Record<string, unknown>;
}) {
  await pushActivityLog({
    ...input,
    extra: input.extra,
  });
}

/** 교사가 같은 반 학생을 모둠에서 제외할 때 (학생 클라이언트는 RTDB 구독으로 동기화) */
export async function adminRemoveStudentFromGroup(
  teacherClassCode: string,
  studentUserId: string,
): Promise<void> {
  const snapshot = await get(ref(realtimeDb, `students/${studentUserId}`));
  if (!snapshot.exists()) {
    throw new Error("학생 정보를 찾을 수 없습니다.");
  }
  const v = snapshot.val() as Record<string, unknown>;
  if (String(v?.classCode ?? "") !== teacherClassCode) {
    throw new Error("이 반 학생만 조정할 수 있습니다.");
  }
  const rawGid = v?.groupId;
  if (rawGid === null || rawGid === undefined || rawGid === "") {
    throw new Error("모둠에 없는 학생입니다.");
  }
  const groupId = Number(rawGid) as GroupId;
  const userName = String(v?.name ?? "학생");
  await leaveGroup(groupId, studentUserId, userName);
}
