import { useSyncExternalStore } from 'react';

export interface BackgroundTask {
  id: string;
  title: string;
  detail: string;
  status: 'running' | 'done' | 'error';
  progress: number | null;
  startedAt: number;
  finishedAt?: number;
}

type TaskControl = {
  update: (patch: { detail?: string; progress?: number | null }) => void;
};

let seq = 0;
let tasks: BackgroundTask[] = [];
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot() {
  return tasks;
}

export function useBackgroundTasks(): BackgroundTask[] {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function dismissBackgroundTask(id: string) {
  tasks = tasks.filter((t) => t.id !== id);
  emit();
}

export function clearFinishedBackgroundTasks() {
  tasks = tasks.filter((t) => t.status === 'running');
  emit();
}

/**
 * Runs an asynchronous workflow detached from any dialog lifecycle and exposes
 * live progress, status, and errors in the sidebar background tasks panel.
 */
export function startBackgroundTask<T = string | void>(
  title: string,
  runner: (ctrl: TaskControl) => Promise<T>,
  initial?: { detail?: string; progress?: number | null }
): Promise<T> {
  const id = `bg-${Date.now()}-${++seq}`;
  let customDetail = false;
  const patchTask = (patch: Partial<BackgroundTask>) => {
    tasks = tasks.map((t) => (t.id === id ? { ...t, ...patch } : t));
    emit();
  };
  tasks = [
    {
      id,
      title,
      detail: initial?.detail ?? 'Starting…',
      status: 'running',
      progress: initial?.progress === undefined ? null : initial.progress,
      startedAt: Date.now(),
    },
    ...tasks.slice(0, 14),
  ];
  emit();

  return runner({
    update: (patch) => {
      if (patch.detail !== undefined) customDetail = true;
      patchTask(patch);
    },
  }).then(
    (result) => {
      if (typeof result === 'string' && result) {
        patchTask({ status: 'done', detail: result, progress: 100, finishedAt: Date.now() });
      } else {
        patchTask({ status: 'done', ...(customDetail ? {} : { detail: 'Completed' }), progress: 100, finishedAt: Date.now() });
      }
      return result;
    },
    (err) => {
      const msg = err instanceof Error ? err.message : String(err || 'Failed');
      patchTask({ status: 'error', detail: msg, progress: null, finishedAt: Date.now() });
      throw err;
    }
  );
}
