/**
 * Global type definitions for the time-window runner plugin: executors, queued
 * tasks, persisted state, and the Host <-> Web RPC payloads.
 *
 * This file contains types only; it is erased when the module is loaded by a
 * runtime that strips TypeScript annotations.
 */
/** The built-in executor: everything passes straight through, no gating. */
export const IMMEDIATE_EXECUTOR_ID = 'immediate';
