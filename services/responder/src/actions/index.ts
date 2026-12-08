// The actions the responder knows. A request of a kind not listed here is left alone.
import type { ResponseKind } from '@kubeshield/shared';
import type { Action } from '../types.js';
import { alert } from './alert.js';
import { isolate } from './isolate.js';
import { undo } from './undo.js';

export const ACTIONS: Partial<Record<ResponseKind, Action>> = { alert, isolate, undo };
