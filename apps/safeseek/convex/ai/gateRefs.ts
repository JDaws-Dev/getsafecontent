/**
 * Convex function references the safety gate needs.
 *
 * `ai/safetyGate.ts` is deliberately free of generated-API imports so it stays
 * a plain, testable helper. The bindings live here instead, in one place, so
 * every caller passes an identical set and nobody can wire a surface up with,
 * say, the concern-alert reference missing.
 */

import { internal } from "../_generated/api";

// Explicitly typed (the gate itself takes these as `any`): leaving the type to
// inference makes it depend on the whole generated API, which includes the
// actions that import this file — a cycle the type checker gives up on.
type GateRefName =
  | "intentCacheGet"
  | "intentCachePut"
  | "insertBlockedSearch"
  | "recordConcernAlert"
  | "getRecentConcernBlocks"
  | "getRecentQueriesForLoopCheck"
  | "sendParentEmail"
  | "noteClassifierDegraded"
  | "sendClassifierDownAlert";

export const SAFETY_GATE_REFS: Record<GateRefName, any> = {
  intentCacheGet: internal.intentCache.get,
  intentCachePut: internal.intentCache.put,
  insertBlockedSearch: internal.searchQueries.insertBlockedSearch,
  recordConcernAlert: internal.searchQueries.recordConcernAlert,
  getRecentConcernBlocks: internal.searchQueries.getRecentConcernBlocks,
  getRecentQueriesForLoopCheck: internal.searchQueries.getRecentQueriesForLoopCheck,
  sendParentEmail: internal.concernAlerts.sendParentEmail,
  noteClassifierDegraded: internal.opsAlerts.noteClassifierDegraded,
  sendClassifierDownAlert: internal.opsAlerts.sendClassifierDownAlert,
};
