/**
 * Browser half of `@local/dsh-timewindow-runner`.
 *
 * This file is a classic script, not an ES module: the Harness module loader
 * evaluates it and calls `window.__ModuleLoader__.load({ id, factory })`. The
 * factory runs lazily, gets React (and friends) from the browser module table,
 * and returns a Cordis plugin object.
 *
 * Three surfaces, all registered into live slots:
 * - `conversation.input.left` — the executor chip, its popover, and the queue badge;
 * - `conversation.input.dock` — the waiting/paused task strip above the composer;
 * - `shell.overlay` — the executor management modal.
 *
 * Host data arrives over one document-relative HTTP route (`timewindow-runner/...`)
 * because a third-party bundle has no generated Remote namespace; the shared
 * store polls it while any component is mounted.
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-timewindow-runner',
  factory(require) {
    const React = require('react');
    const { createPortal } = require('react-dom');
    const h = React.createElement;
    const { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } = React;

    const NS = 'timewindow-runner';
    const ROUTE = 'timewindow-runner';
    const POLL_MS = 3000;
    const FETCH_TIMEOUT_MS = 10000;
    const IMMEDIATE = 'immediate';

    /* ---------------------------------------------------------------- *
     * Localized copy                                                    *
     * ---------------------------------------------------------------- */

    const zh = {
      'executor.label': '时间窗口执行器',
      'executor.immediate': '立即执行',
      'executor.immediateHint': '提交后直接发送，不经过时间窗口',
      'executor.windowOpen': '窗口开启中',
      'executor.windowClosed': '窗口已关闭',
      'executor.nextOpen': '下次开启',
      'executor.none': '还没有时间窗口执行器',
      'policy.label': '超窗策略',
      'policy.pause': '超窗暂停',
      'policy.continue': '超窗继续',
      'policy.pauseHint': '离开窗口后在安全检查点挂起，下一个窗口自动恢复',
      'policy.continueHint': '一旦在窗口内开始，就一直跑到结束',
      'policy.needsExecutor': '先选择一个时间窗口执行器，策略才会生效',
            'queue.lastError': '错误',
      'queue.retry': '重试',
      'queue.dismiss': '清除',
      'queue.collapse': '折叠队列',
      'queue.expand': '展开队列',
      'queue.title': '时间窗口队列',
      'queue.running': '执行中',
      'queue.waiting': '等待窗口',
      'queue.paused': '已挂起',
      'queue.completed': '已完成',
      'queue.failed': '失败',
      'queue.cancelled': '已取消',
      'queue.empty': '没有等待中的任务',
      'queue.nextRun': '将在 {time} 自动执行',
      'queue.noAutoRun': '不会自动执行',
      'queue.more': '还有 {count} 个任务',
      'action.runNow': '立即执行',
      'action.cancel': '取消',
      'action.manage': '管理时间窗口…',
      'action.close': '关闭',
      'action.add': '新增执行器',
      'action.save': '保存',
      'action.edit': '编辑',
      'action.delete': '删除',
      'action.retry': '重试',
      'manager.title': '时间窗口执行器',
      'manager.subtitle': '任务只在对应的窗口内开始执行；窗口外提交会零消耗排队。',
      'manager.name': '名称',
      'manager.namePlaceholder': '例如：夜间错峰档',
      'manager.start': '开始时间',
      'manager.end': '结束时间',
      'manager.dateStart': '开始日期',
      'manager.dateEnd': '结束日期',
      'manager.dateRangeHint': '留空表示不限制日期（每天循环）；填写后仅在该日期范围内开启。跨午夜窗口以开始日期为准：结束日期当晚开始的窗口会跑到次日结束时间。',
      'manager.dateFrom': '自 {date} 起',
      'manager.dateUntil': '截至 {date}',
      'manager.dateWithin': '{start} 至 {end}',
      'manager.dateRangeInvalid': '开始日期不能晚于结束日期',
      'executor.dateExpired': '已超过日期范围，不会自动执行，请手动执行或调整日期范围',
      'wheel.hours': '小时',
      'wheel.minutes': '分钟',
      'wheel.hint': '滚动或使用方向键选择时间',
      'manager.timezone': '时区',
      'manager.policy': '默认超窗策略',
      'manager.enabled': '启用',
      'manager.overnight': '跨午夜',
      'manager.disabled': '已停用',
      'manager.allDay': '全天',
      'manager.pending': '{count} 个任务绑定',
      'manager.confirmDelete': '删除后，等待中的任务会被取消。确定删除？',
      'manager.sameTimeHint': '开始与结束相同表示全天可用',
      'manager.emptyDraft': '填写名称与时间后保存',
      'state.loading': '正在读取队列…',
      'state.offline': '无法连接 Host 服务',
      'state.badge': '{count} 个任务排队',
      'state.badgeZero': '队列为空',
      'error.prefix': '操作失败：',
      'field.invalidTime': '时间格式应为 HH:mm',
      'field.invalidDate': '日期应为 YYYY-MM-DD',
    };

    const en = {
      'executor.label': 'Time window executor',
      'executor.immediate': 'Run immediately',
      'executor.immediateHint': 'Send the prompt right away, with no window gate',
      'executor.windowOpen': 'Window open',
      'executor.windowClosed': 'Window closed',
      'executor.nextOpen': 'Next opening',
      'executor.none': 'No time window executors yet',
      'policy.label': 'Overflow policy',
      'policy.pause': 'Pause at window end',
      'policy.continue': 'Finish after window end',
      'policy.pauseHint': 'Parks at the next safe checkpoint and resumes in the next window',
      'policy.continueHint': 'Once started inside the window, runs to the end',
      'policy.needsExecutor': 'Pick a time window executor first; the policy applies to it',
            'queue.lastError': 'Error',
      'queue.retry': 'Retry',
      'queue.dismiss': 'Dismiss',
      'queue.collapse': 'Collapse the queue',
      'queue.expand': 'Expand the queue',
      'queue.title': 'Time window queue',
      'queue.running': 'Running',
      'queue.waiting': 'Waiting for window',
      'queue.paused': 'Paused',
      'queue.completed': 'Completed',
      'queue.failed': 'Failed',
      'queue.cancelled': 'Cancelled',
      'queue.empty': 'Nothing is waiting',
      'queue.nextRun': 'Runs automatically at {time}',
      'queue.noAutoRun': 'Will not run automatically',
      'queue.more': '{count} more tasks',
      'action.runNow': 'Run now',
      'action.cancel': 'Cancel',
      'action.manage': 'Manage time windows…',
      'action.close': 'Close',
      'action.add': 'Add executor',
      'action.save': 'Save',
      'action.edit': 'Edit',
      'action.delete': 'Delete',
      'action.retry': 'Retry',
      'manager.title': 'Time window executors',
      'manager.subtitle': 'Work starts only inside its window; a prompt submitted outside is queued with no model request.',
      'manager.name': 'Name',
      'manager.namePlaceholder': 'e.g. Night off-peak',
      'manager.start': 'Start',
      'manager.end': 'End',
      'manager.dateStart': 'Start date',
      'manager.dateEnd': 'End date',
      'manager.dateRangeHint': 'Leave empty for no date limit (repeats daily). When set, the window only opens inside this date range. An overnight window is anchored to its start date: the window starting on the end date runs to its usual end the next morning.',
      'manager.dateFrom': 'from {date}',
      'manager.dateUntil': 'until {date}',
      'manager.dateWithin': '{start} to {end}',
      'manager.dateRangeInvalid': 'Start date must not be after the end date',
      'executor.dateExpired': 'Past the date range: will not run automatically — run it manually or adjust the range',
      'wheel.hours': 'Hour',
      'wheel.minutes': 'Minute',
      'wheel.hint': 'Scroll the wheels, or use the arrow keys',
      'manager.timezone': 'Timezone',
      'manager.policy': 'Default overflow policy',
      'manager.enabled': 'Enabled',
      'manager.overnight': 'Overnight',
      'manager.disabled': 'disabled',
      'manager.allDay': 'All day',
      'manager.pending': '{count} tasks bound',
      'manager.confirmDelete': 'Deleting this executor cancels its waiting tasks. Continue?',
      'manager.sameTimeHint': 'Equal start and end means the window is always open',
      'manager.emptyDraft': 'Fill in a name and both times to save',
      'state.loading': 'Reading the queue…',
      'state.offline': 'Cannot reach the Host service',
      'state.badge': '{count} queued',
      'state.badgeZero': 'Queue empty',
      'error.prefix': 'Action failed: ',
      'field.invalidTime': 'Time must be HH:mm',
      'field.invalidDate': 'Date must be YYYY-MM-DD',
    };

    /* ---------------------------------------------------------------- *
     * Host store                                                        *
     * ---------------------------------------------------------------- */

    function emptySnapshot() {
      return {
        ready: false,
        loading: true,
        error: null,
        status: null,
        selection: null,
        /** Session the current `selection` belongs to; null while unknown. */
        selectionSessionId: null,
        sessionId: null,
        managerOpen: false,
        busyOp: null,
        actionError: null,
      };
    }

    function createHostStore() {
      let snapshot = emptySnapshot();
      const listeners = new Set();
      const sessions = new Map();
      let timer = null;
      let mounted = 0;
      // Responses are applied per session and only when they are newer than
      // the last applied one, so a slow poll cannot overwrite a fresh POST.
      let refreshSeq = 0;
      const appliedSeq = new Map();

      const emit = () => {
        for (const listener of [...listeners]) listener();
      };

      const patch = (next) => {
        snapshot = { ...snapshot, ...next };
        emit();
      };

      async function fetchWithTimeout(url, init) {
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const timerId =
          controller && typeof setTimeout === 'function'
            ? setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
            : null;
        try {
          return await fetch(url, controller ? { ...init, signal: controller.signal } : init);
        } finally {
          if (timerId !== null && typeof clearTimeout === 'function') clearTimeout(timerId);
        }
      }

      async function fetchState(sessionId) {
        const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
        const response = await fetchWithTimeout(`${ROUTE}/state${query}`, { headers: { accept: 'application/json' } });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const payload = await response.json();
        if (!payload || payload.ok !== true) throw new Error(payload && payload.error ? payload.error : 'state failed');
        return payload.value;
      }

      async function refresh() {
        // Never single-flight across sessions: a request for the session the
        // user just left must not become the answer for the new one.
        const requestedSessionId = snapshot.sessionId;
        const key = requestedSessionId ?? '';
        const seq = ++refreshSeq;
        try {
          const value = await fetchState(requestedSessionId);
          if (requestedSessionId !== snapshot.sessionId) return;
          if (seq < (appliedSeq.get(key) ?? 0)) return;
          appliedSeq.set(key, seq);
          patch({
            ready: true,
            loading: false,
            error: null,
            status: value.status ?? null,
            selection: value.selection ?? null,
            selectionSessionId: requestedSessionId,
          });
        } catch (error) {
          if (requestedSessionId !== snapshot.sessionId) return;
          if (seq < (appliedSeq.get(key) ?? 0)) return;
          appliedSeq.set(key, seq);
          patch({ loading: false, error: error instanceof Error ? error.message : String(error) });
        }
      }

      async function call(op, body) {
        patch({ busyOp: op, actionError: null });
        try {
          const response = await fetchWithTimeout(`${ROUTE}/${op}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify(body ?? {}),
          });
          const payload = await response.json().catch(() => null);
          if (!payload || payload.ok !== true) {
            throw new Error(payload && payload.error ? payload.error : `HTTP ${response.status}`);
          }
          // A selection mutation already has its authoritative answer; show it
          // immediately instead of waiting for the next poll.
          if (op === 'select' && payload.value && typeof payload.value === 'object' && body && typeof body.sessionId === 'string') {
            patch({ selection: payload.value, selectionSessionId: body.sessionId });
          }
          await refresh();
          return payload.value;
        } catch (error) {
          // Surface the failure instead of failing silently in the console.
          patch({ actionError: error instanceof Error ? error.message : String(error) });
          throw error;
        } finally {
          patch({ busyOp: null });
        }
      }

      const refreshOnFocus = () => {
        if (document.visibilityState === 'hidden') return;
        void refresh();
      };

      function ensurePolling() {
        if (timer !== null) return;
        timer = setInterval(() => {
          if (document.visibilityState === 'hidden') return;
          void refresh();
        }, POLL_MS);
        window.addEventListener('focus', refreshOnFocus);
        document.addEventListener('visibilitychange', refreshOnFocus);
        void refresh();
      }

      function stopPolling() {
        if (timer === null) return;
        clearInterval(timer);
        timer = null;
        window.removeEventListener('focus', refreshOnFocus);
        document.removeEventListener('visibilitychange', refreshOnFocus);
      }

      return {
        getSnapshot: () => snapshot,
        subscribe(listener) {
          listeners.add(listener);
          mounted += 1;
          ensurePolling();
          return () => {
            listeners.delete(listener);
            mounted -= 1;
            if (mounted === 0) stopPolling();
          };
        },
        watch(sessionId) {
          if (!sessionId) return () => undefined;
          sessions.set(sessionId, (sessions.get(sessionId) ?? 0) + 1);
          if (snapshot.sessionId !== sessionId) {
            patch({ sessionId });
            void refresh();
          }
          return () => {
            const next = (sessions.get(sessionId) ?? 1) - 1;
            if (next <= 0) {
              sessions.delete(sessionId);
              appliedSeq.delete(sessionId);
            }
            else sessions.set(sessionId, next);
            if (snapshot.sessionId === sessionId && !sessions.has(sessionId)) {
              const fallback = [...sessions.keys()][0] ?? null;
              // Do not fetch for a null fallback: the refresh for the session
              // that mounts next must not be answered by a request that has no
              // session (its selection is always null and would flash the
              // "immediate" chip for the new session).
              if (fallback !== null) {
                patch({ sessionId: fallback });
                void refresh();
              } else {
                patch({ sessionId: null, selection: null, selectionSessionId: null });
              }
            }
          };
        },
        refresh,
        call,
        setManagerOpen(open) {
          if (snapshot.managerOpen === open) return;
          patch({ managerOpen: open });
        },
        isManagerOpen: () => snapshot.managerOpen,
      };
    }

    /* ---------------------------------------------------------------- *
     * Small UI helpers                                                  *
     * ---------------------------------------------------------------- */

    function useRunner(runner, sessionId) {
      useEffect(() => runner.watch(sessionId), [runner, sessionId]);
      return useSyncExternalStore(runner.subscribe, runner.getSnapshot, runner.getSnapshot);
    }

    function formatClock(value) {
      if (!value) return '';
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return '';
      const now = new Date();
      const sameDay = date.toDateString() === now.toDateString();
      const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
      if (sameDay) return time;
      return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${time}`;
    }

    function statusLabel(t, status) {
      switch (status) {
        case 'RUNNING':
          return t('queue.running');
        case 'QUEUED_WAITING':
          return t('queue.waiting');
        case 'PAUSED_OUT_OF_WINDOW':
          return t('queue.paused');
        case 'COMPLETED':
          return t('queue.completed');
        case 'FAILED':
          return t('queue.failed');
        case 'CANCELLED':
          return t('queue.cancelled');
        default:
          return status;
      }
    }

    function statusTone(status) {
      switch (status) {
        case 'RUNNING':
          return 'running';
        case 'QUEUED_WAITING':
          return 'waiting';
        case 'PAUSED_OUT_OF_WINDOW':
          return 'paused';
        case 'FAILED':
          return 'failed';
        default:
          return 'idle';
      }
    }

    function ClockGlyph(props) {
      const size = props.size ?? 14;
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          'aria-hidden': true,
          style: { flex: 'none' },
        },
        h('circle', { cx: 8, cy: 8, r: 6.1, stroke: 'currentColor', strokeWidth: 1.5 }),
        h('path', { d: 'M8 4.6V8l2.4 1.5', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
      );
    }

    function ChevronGlyph() {
      return h(
        'svg',
        { width: 10, height: 10, viewBox: '0 0 10 10', fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M2.5 4L5 6.5L7.5 4', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round' }),
      );
    }

    function CloseGlyph() {
      return h(
        'svg',
        { width: 12, height: 12, viewBox: '0 0 12 12', fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M3 3l6 6M9 3l-6 6', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
      );
    }

    function dateRangeLabel(t, executor) {
      const start = typeof executor.dateStart === 'string' ? executor.dateStart : '';
      const end = typeof executor.dateEnd === 'string' ? executor.dateEnd : '';
      if (start && end) return t('manager.dateWithin').replace('{start}', start).replace('{end}', end);
      if (start) return t('manager.dateFrom').replace('{date}', start);
      if (end) return t('manager.dateUntil').replace('{date}', end);
      return '';
    }

    function describeExecutor(t, executor) {
      const windowText = executor.startTime === executor.endTime ? t('manager.allDay') : `${executor.startTime}-${executor.endTime}`;
      const rangeText = dateRangeLabel(t, executor);
      const overnight = executor.startTime > executor.endTime ? ` · ${t('manager.overnight')}` : '';
      const state = executor.enabled === false
        ? ` · ${t('manager.disabled')}`
        : ` · ${executor.open ? t('executor.windowOpen') : t('executor.windowClosed')}`;
      return `${rangeText ? `${rangeText} ` : ''}${windowText}${overnight} · ${executor.timezone}${state}`;
    }

    function nextRunText(t, task) {
      if (!task.nextRunAt) return t('queue.noAutoRun');
      return t('queue.nextRun').replace('{time}', formatClock(task.nextRunAt));
    }

    /* ---------------------------------------------------------------- *
     * Popover                                                           *
     * ---------------------------------------------------------------- */

    /** Keep Tab inside one panel until it closes. */
    function trapTab(event, container) {
      if (event.key !== 'Tab' || !container) return;
      const focusable = Array.from(
        container.querySelectorAll(
          'button:not([disabled]),[href],input:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])',
        ),
      );
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === container)) {
        event.preventDefault();
        last.focus?.();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus?.();
      }
    }

    function AnchoredPopover(props) {
      const { anchor, onClose, children, label } = props;
      const panelRef = useRef(null);
      const [position, setPosition] = useState(null);

      useEffect(() => {
        const update = () => {
          const rect = anchor?.current?.getBoundingClientRect?.();
          if (!rect) return;
          const width = Math.min(340, Math.max(280, window.innerWidth - 24));
          const left = Math.min(Math.max(12, rect.left), Math.max(12, window.innerWidth - width - 12));
          // The chip sits on the composer, so the popover grows upward from it.
          const bottom = Math.max(12, window.innerHeight - rect.top + 8);
          const maxHeight = Math.max(200, rect.top - 20);
          setPosition({ left, bottom, width, maxHeight });
        };
        update();
        window.addEventListener('resize', update);
        window.addEventListener('scroll', update, true);
        return () => {
          window.removeEventListener('resize', update);
          window.removeEventListener('scroll', update, true);
        };
      }, [anchor]);

      useEffect(() => {
        const onKey = (event) => {
          if (event.key === 'Escape') onClose();
        };
        const onPointer = (event) => {
          if (panelRef.current && panelRef.current.contains(event.target)) return;
          if (anchor?.current && anchor.current.contains(event.target)) return;
          onClose();
        };
        window.addEventListener('keydown', onKey);
        window.addEventListener('mousedown', onPointer);
        return () => {
          window.removeEventListener('keydown', onKey);
          window.removeEventListener('mousedown', onPointer);
        };
      }, [anchor, onClose]);

      useEffect(() => {
        if (!position) return;
        panelRef.current?.focus?.();
      }, [position]);

      if (!position) return null;
      return createPortal(
        h(
          'div',
          {
            ref: panelRef,
            className: 'twr-popover',
            role: 'dialog',
            'aria-label': label,
            'aria-modal': 'false',
            tabIndex: -1,
            onKeyDown: (event) => trapTab(event, panelRef.current),
            style: {
              position: 'fixed',
              left: position.left,
              bottom: position.bottom,
              width: position.width,
              maxHeight: position.maxHeight,
              zIndex: 1100,
            },
          },
          children,
        ),
        document.body,
      );
    }

    /* ---------------------------------------------------------------- *
     * Executor chip (conversation.input.left)                           *
     * ---------------------------------------------------------------- */

    function ExecutorChip(props) {
      const { runner, sessionId, t } = props;
      const snapshot = useRunner(runner, sessionId);
      const [open, setOpen] = useState(false);
      const anchorRef = useRef(null);
      const status = snapshot.status;
      // The selection is per session: until the answer for this session
      // arrives, treat it as unknown instead of showing the previous one.
      const selectionReady = snapshot.selectionSessionId === sessionId;
      const selection = selectionReady ? snapshot.selection : null;
      const executors = status?.executors ?? [];
      const counts = status?.counts ?? { queued: 0, paused: 0, running: 0, total: 0 };
      const selected = selection ? executors.find((executor) => executor.id === selection.executorId) : undefined;
      const isImmediate = selectionReady && (!selection || selection.executorId === IMMEDIATE);
      const unknown = !status || !selectionReady;
      const label = unknown
        ? snapshot.error
          ? t('state.offline')
          : t('state.loading')
        : isImmediate
          ? t('executor.immediate')
          : selected?.name ?? t('executor.immediate');

      const choose = useCallback(
        async (executorId) => {
          if (!sessionId) return;
          try {
            await runner.call('select', {
              sessionId,
              executorId,
              ...(selection?.overflowPolicy ? { overflowPolicy: selection.overflowPolicy } : {}),
            });
          } catch (error) {
            console.warn('[timewindow-runner] select failed', error);
          }
        },
        [runner, sessionId, selection?.overflowPolicy],
      );

      const choosePolicy = useCallback(
        async (policy) => {
          if (!sessionId || !selectionReady) return;
          try {
            await runner.call('select', {
              sessionId,
              executorId: selection?.executorId ?? IMMEDIATE,
              overflowPolicy: policy,
            });
          } catch (error) {
            console.warn('[timewindow-runner] policy change failed', error);
          }
        },
        [runner, sessionId, selectionReady, selection?.executorId],
      );

      const tone = unknown ? 'unknown' : isImmediate ? 'immediate' : selection?.open ? 'open' : 'closed';
      const badge = counts.total;
      const stateText = unknown ? label : isImmediate ? t('executor.immediateHint') : selection?.open ? t('executor.windowOpen') : t('executor.windowClosed');

      return h(
        React.Fragment,
        null,
        h(
          'button',
          {
            ref: anchorRef,
            type: 'button',
            className: `twr-chip twr-chip-${tone}${open ? ' twr-chip-active' : ''}`,
            title: `${label} · ${stateText}`,
            'aria-label': `${t('executor.label')}: ${label} · ${stateText}`,
            'aria-haspopup': 'dialog',
            'aria-expanded': open,
            'aria-controls': open ? 'twr-popover-panel' : undefined,
            onClick: () => setOpen((value) => !value),
            onMouseDown: (event) => event.preventDefault(),
          },
          h(ClockGlyph),
          h('span', { className: 'twr-chip-label' }, label),
          badge > 0
            ? h('span', { className: 'twr-badge', title: t('state.badge').replace('{count}', String(badge)) }, String(badge))
            : null,
          h('span', { className: 'twr-chip-chevron' }, h(ChevronGlyph)),
        ),
        open
          ? h(
              AnchoredPopover,
              { anchor: anchorRef, onClose: () => setOpen(false) },
              h(PopoverBody, {
                t,
                executors,
                selection,
                isImmediate,
                policyDisabled: !selectionReady,
                counts,
                busyOp: snapshot.busyOp,
                error: snapshot.error,
                actionError: snapshot.actionError,
                onChoose: choose,
                onChoosePolicy: choosePolicy,
                onManage: () => {
                  setOpen(false);
                  runner.setManagerOpen(true);
                },
              }),
            )
          : null,
      );
    }

    function PopoverBody(props) {
      const { t, executors, selection, isImmediate, policyDisabled, counts, onChoose, onChoosePolicy, onManage, error, actionError } = props;
      const policy = selection?.overflowPolicy ?? 'pause';

      // Arrow keys move between the radio rows; Tab leaves the panel.
      const onListKeyDown = (event) => {
        const keys = ['ArrowDown', 'ArrowUp', 'Home', 'End'];
        if (!keys.includes(event.key)) return;
        const rows = Array.from(event.currentTarget.querySelectorAll('[role="radio"]'));
        if (rows.length === 0) return;
        event.preventDefault();
        const index = rows.indexOf(document.activeElement);
        let next = 0;
        if (event.key === 'ArrowDown') next = index < 0 ? 0 : (index + 1) % rows.length;
        else if (event.key === 'ArrowUp') next = index <= 0 ? rows.length - 1 : index - 1;
        else if (event.key === 'End') next = rows.length - 1;
        rows[next]?.focus?.();
      };

      return h(
        'div',
        { className: 'twr-popover-inner', id: 'twr-popover-panel', tabIndex: -1 },
        h('div', { className: 'twr-popover-title' }, t('executor.label')),
        h(
          'div',
          {
            className: 'twr-option-list',
            role: 'radiogroup',
            'aria-label': t('executor.label'),
            onKeyDown: onListKeyDown,
          },
          h(OptionRow, {
            t,
            selected: isImmediate,
            title: t('executor.immediate'),
            description: t('executor.immediateHint'),
            onSelect: () => onChoose(IMMEDIATE),
            tone: 'immediate',
          }),
          ...executors.map((executor) =>
            h(OptionRow, {
              key: executor.id,
              t,
              selected: selection?.executorId === executor.id,
              title: executor.name,
              description: describeExecutor(t, executor),
              tone: executor.enabled ? (executor.open ? 'open' : 'closed') : 'disabled',
              trailing: executor.pendingCount > 0 ? String(executor.pendingCount) : '',
              disabled: !executor.enabled,
              onSelect: () => onChoose(executor.id),
            }),
          ),
        ),
        executors.length === 0 ? h('div', { className: 'twr-hint' }, t('executor.none')) : null,
        h('div', { className: 'twr-divider' }),
        h('div', { className: 'twr-popover-title' }, t('policy.label')),
        h(
          'div',
          { className: 'twr-segment', role: 'group', 'aria-label': t('policy.label') },
          h(
            'button',
            {
              type: 'button',
              className: `twr-segment-button${policy === 'pause' ? ' twr-segment-on' : ''}`,
              'aria-pressed': policy === 'pause',
              disabled: policyDisabled === true,
              onClick: () => onChoosePolicy('pause'),
            },
            t('policy.pause'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: `twr-segment-button${policy === 'continue' ? ' twr-segment-on' : ''}`,
              'aria-pressed': policy === 'continue',
              disabled: policyDisabled === true,
              onClick: () => onChoosePolicy('continue'),
            },
            t('policy.continue'),
          ),
        ),
        h('div', { className: 'twr-hint' }, policy === 'pause' ? t('policy.pauseHint') : t('policy.continueHint')),
        isImmediate ? h('div', { className: 'twr-hint' }, t('policy.needsExecutor')) : null,
        !isImmediate && selection?.nextOpenAt
          ? h('div', { className: 'twr-hint twr-hint-strong' }, `${t('executor.nextOpen')}: ${formatClock(selection.nextOpenAt)}`)
          : null,
        !isImmediate &&
        selection &&
        !selection.open &&
        !selection.nextOpenAt &&
        executors.find((executor) => executor.id === selection.executorId)?.dateEnd
          ? h('div', { className: 'twr-hint twr-hint-strong' }, t('executor.dateExpired'))
          : null,
        counts.total > 0
          ? h('div', { className: 'twr-hint' }, `${t('queue.title')}: ${counts.total}`)
          : null,
        error ? h('div', { className: 'twr-error', role: 'alert' }, `${t('error.prefix')}${error}`) : null,
        actionError ? h('div', { className: 'twr-error', role: 'alert' }, `${t('error.prefix')}${actionError}`) : null,
        h('div', { className: 'twr-divider' }),
        h(
          'button',
          { type: 'button', className: 'twr-text-button', onClick: onManage },
          t('action.manage'),
        ),
      );
    }

    function OptionRow(props) {
      const { t, selected, title, description, onSelect, tone, trailing, disabled } = props;
      return h(
        'button',
        {
          type: 'button',
          role: 'radio',
          'aria-checked': selected === true,
          disabled: disabled === true,
          className: `twr-option${selected ? ' twr-option-on' : ''}${disabled ? ' twr-option-disabled' : ''}`,
          onClick: onSelect,
        },
        h('span', { className: `twr-dot twr-dot-${tone ?? 'closed'}` }),
        h(
          'span',
          { className: 'twr-option-body' },
          h('span', { className: 'twr-option-title' }, title),
          h('span', { className: 'twr-option-desc' }, description),
        ),
        trailing ? h('span', { className: 'twr-option-trailing', title: t('manager.pending').replace('{count}', String(trailing)) }, trailing) : null,
        selected ? h('span', { className: 'twr-check', 'aria-hidden': true }, '✓') : null,
      );
    }

    /* ---------------------------------------------------------------- *
     * Queue dock (conversation.input.dock)                              *
     * ---------------------------------------------------------------- */

    function QueueDock(props) {
      const { runner, sessionId, t } = props;
      const snapshot = useRunner(runner, sessionId);
      const [collapsed, setCollapsed] = useState(false);
      const active = (snapshot.status?.tasks ?? []).filter((task) => task.sessionId === sessionId);
      const failures = (snapshot.status?.recentFailures ?? []).filter((task) => task.sessionId === sessionId);
      const rows = [...active, ...failures];
      const actionError = snapshot.actionError;
      if (rows.length === 0 && !actionError) return null;

      const act = async (op, taskId, extra) => {
        try {
          await runner.call(op, { ...(taskId ? { taskId } : {}), ...(extra ?? {}) });
        } catch {
          // The store keeps the message in `actionError`; the banner below shows it.
        }
      };

      const visible = collapsed ? [] : rows;
      const canCancel = (task) => task.status !== 'RUNNING';

      return h(
        'div',
        {
          className: 'twr-dock',
          role: 'status',
          'aria-live': 'polite',
          'aria-label': t('queue.title'),
        },
        h(
          'div',
          { className: 'twr-dock-head' },
          h(ClockGlyph, { size: 13 }),
          h('span', { className: 'twr-dock-title' }, t('queue.title')),
          h('span', { className: 'twr-dock-count' }, String(rows.length)),
          failures.length > 0
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'twr-text-button twr-dock-clear',
                  onClick: () => act('clear-finished', null, { sessionId }),
                },
                t('queue.dismiss'),
              )
            : null,
          h(
            'button',
            {
              type: 'button',
              className: 'twr-text-button twr-dock-toggle',
              onClick: () => setCollapsed((value) => !value),
              'aria-expanded': !collapsed,
              'aria-controls': 'twr-dock-list',
              'aria-label': collapsed ? t('queue.expand') : t('queue.collapse'),
              style: { transform: collapsed ? 'rotate(180deg)' : 'none', transition: 'transform .12s ease' },
            },
            h(ChevronGlyph),
          ),
        ),
        actionError
          ? h('div', { className: 'twr-dock-error', role: 'alert' }, `${t('error.prefix')}${actionError}`)
          : null,
        rows.length === 0
          ? null
          : h(
              'div',
              { className: 'twr-dock-list', id: 'twr-dock-list', hidden: collapsed },
              ...visible.map((task) =>
                h(
                  'div',
                  { key: task.id, className: `twr-task${task.status === 'FAILED' ? ' twr-task-failed' : ''}` },
                  h('span', { className: `twr-dot twr-dot-${statusTone(task.status)}` }),
                  h(
                    'div',
                    { className: 'twr-task-main' },
                    h('div', { className: 'twr-task-title', title: task.prompt }, task.title || task.executorName),
                    h(
                      'div',
                      { className: 'twr-task-meta' },
                      `${statusLabel(t, task.status)} · ${task.executorName} · ${
                        task.overflowPolicy === 'pause' ? t('policy.pause') : t('policy.continue')
                      }${task.status !== 'RUNNING' ? ` · ${nextRunText(t, task)}` : ''}`,
                    ),
                    task.lastError
                      ? h('div', { className: 'twr-task-error', title: task.lastError }, `${t('queue.lastError')}: ${task.lastError}`)
                      : null,
                  ),
                  h(
                    'div',
                    { className: 'twr-task-actions' },
                    task.status === 'FAILED'
                      ? h(
                          'button',
                          { type: 'button', className: 'twr-text-button', onClick: () => act('retry', task.id) },
                          t('queue.retry'),
                        )
                      : task.status === 'RUNNING'
                        ? null
                        : h(
                            'button',
                            { type: 'button', className: 'twr-text-button', onClick: () => act('run-now', task.id) },
                            t('action.runNow'),
                          ),
                    canCancel(task)
                      ? h(
                          'button',
                          { type: 'button', className: 'twr-text-button twr-text-button-danger', onClick: () => act('cancel', task.id) },
                          t('action.cancel'),
                        )
                      : null,
                  ),
                ),
              ),
            ),
      );
    }


    /* ---------------------------------------------------------------- *
     * Wheel time picker                                                 *
     * ---------------------------------------------------------------- */

    const TIME_PATTERN = /^([01]?\d|2[0-3]):[0-5]\d$/;
    const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

    /** True for a real calendar date in `YYYY-MM-DD` form (rejects e.g. Feb 30). */
    function isValidDateString(value) {
      if (!DATE_PATTERN.test(value)) return false;
      const parts = value.split('-').map(Number);
      const probe = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
      return (
        probe.getUTCFullYear() === parts[0] &&
        probe.getUTCMonth() === parts[1] - 1 &&
        probe.getUTCDate() === parts[2]
      );
    }

    // Five 28px rows with the middle one centered: one wheel turn = one row.
    const WHEEL_ITEM_HEIGHT = 28;

    let wheelIdCounter = 0;
    const useStableId = typeof React.useId === 'function'
      ? () => React.useId()
      : () => {
          // Older React: mint one id per mounted column and keep it stable.
          const ref = useRef(null);
          if (ref.current === null) {
            wheelIdCounter += 1;
            ref.current = `twr-wheel-${wheelIdCounter}`;
          }
          return ref.current;
        };

    /**
     * One snapping wheel column.
     *
     * Native scrolling does the gesture (mouse wheel, touch, trackpad); CSS
     * scroll-snap aligns the rows; a rAF-throttled scroll listener reports the
     * centered row. Keyboard input is handled explicitly, so the picker works
     * without a pointer.
     */
    function WheelColumn(props) {
      const { items, value, onChange, ariaLabel } = props;
      const trackRef = useRef(null);
      const currentValueRef = useRef(value);
      const lastScrollAtRef = useRef(0);
      const frameRef = useRef(0);
      const idPrefix = useStableId();
      const index = Math.max(0, items.indexOf(value));

      useEffect(() => {
        currentValueRef.current = value;
      }, [value]);

      // Follow external value changes, but never fight a wheel the user is turning.
      useEffect(() => {
        const track = trackRef.current;
        if (!track) return;
        if (Date.now() - lastScrollAtRef.current < 240) return;
        const target = index * WHEEL_ITEM_HEIGHT;
        if (Math.abs(track.scrollTop - target) > 1) track.scrollTop = target;
      }, [index]);

      useEffect(() => {
        const track = trackRef.current;
        if (!track) return undefined;
        const commit = (nextIndex) => {
          const clamped = Math.min(items.length - 1, Math.max(0, nextIndex));
          const next = items[clamped];
          if (next === undefined || next === currentValueRef.current) return;
          currentValueRef.current = next;
          onChange(next);
        };
        const onScroll = () => {
          lastScrollAtRef.current = Date.now();
          if (frameRef.current) return;
          frameRef.current = requestAnimationFrame(() => {
            frameRef.current = 0;
            commit(Math.round(track.scrollTop / WHEEL_ITEM_HEIGHT));
          });
        };
        track.addEventListener('scroll', onScroll, { passive: true });
        return () => {
          track.removeEventListener('scroll', onScroll);
          if (frameRef.current) cancelAnimationFrame(frameRef.current);
          frameRef.current = 0;
        };
      }, [items, onChange]);

      const jumpTo = (nextIndex) => {
        const track = trackRef.current;
        const clamped = Math.min(items.length - 1, Math.max(0, nextIndex));
        lastScrollAtRef.current = Date.now();
        if (track) track.scrollTo({ top: clamped * WHEEL_ITEM_HEIGHT, behavior: 'smooth' });
        const next = items[clamped];
        if (next !== undefined && next !== currentValueRef.current) {
          currentValueRef.current = next;
          onChange(next);
        }
      };

      const onKeyDown = (event) => {
        const steps = { ArrowUp: -1, ArrowDown: 1, PageUp: -5, PageDown: 5 };
        if (event.key in steps) {
          event.preventDefault();
          jumpTo(index + steps[event.key]);
          return;
        }
        if (event.key === 'Home') {
          event.preventDefault();
          jumpTo(0);
        } else if (event.key === 'End') {
          event.preventDefault();
          jumpTo(items.length - 1);
        }
      };

      return h(
        'div',
        { className: 'twr-wheel-column' },
        h(
          'div',
          {
            ref: trackRef,
            className: 'twr-wheel-track',
            tabIndex: 0,
            role: 'listbox',
            'aria-label': ariaLabel,
            'aria-activedescendant': `${idPrefix}-${index}`,
            onKeyDown,
          },
          h('div', { className: 'twr-wheel-pad', 'aria-hidden': true }),
          ...items.map((item, itemIndex) =>
            h(
              'div',
              {
                key: item,
                id: `${idPrefix}-${itemIndex}`,
                role: 'option',
                'aria-selected': item === value,
                className: `twr-wheel-item${item === value ? ' twr-wheel-item-on' : ''}`,
                onClick: () => jumpTo(itemIndex),
              },
              item,
            ),
          ),
          h('div', { className: 'twr-wheel-pad', 'aria-hidden': true }),
        ),
        h('span', { className: 'twr-wheel-band', 'aria-hidden': true }),
        h('span', { className: 'twr-wheel-fade twr-wheel-fade-top', 'aria-hidden': true }),
        h('span', { className: 'twr-wheel-fade twr-wheel-fade-bottom', 'aria-hidden': true }),
      );
    }

    /** A `HH:mm` control made of two wheels. */
    function TimeWheel(props) {
      const { label, value, onChange, t } = props;
      const parts = TIME_PATTERN.test(value) ? value.split(':') : ['00', '00'];
      const hour = Number(parts[0]);
      const minute = Number(parts[1]);
      const hours = useMemo(() => Array.from({ length: 24 }, (_, index) => String(index).padStart(2, '0')), []);
      const minutes = useMemo(() => Array.from({ length: 60 }, (_, index) => String(index).padStart(2, '0')), []);
      const setHour = useCallback((next) => onChange(`${next}:${parts[1]}`), [onChange, parts[1]]);
      const setMinute = useCallback((next) => onChange(`${parts[0]}:${next}`), [onChange, parts[0]]);
      return h(
        'div',
        { className: 'twr-wheel-group' },
        h(
          'span',
          { className: 'twr-field-label' },
          `${label} · ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
        ),
        h(
          'div',
          { className: 'twr-wheel' },
          h(WheelColumn, { items: hours, value: parts[0], onChange: setHour, ariaLabel: `${label} ${t('wheel.hours')}` }),
          h('span', { className: 'twr-wheel-colon', 'aria-hidden': true }, ':'),
          h(WheelColumn, { items: minutes, value: parts[1], onChange: setMinute, ariaLabel: `${label} ${t('wheel.minutes')}` }),
        ),
      );
    }

    /* ---------------------------------------------------------------- *
     * Management modal (shell.overlay)                                  *
     * ---------------------------------------------------------------- */

    function emptyDraft() {
      return { id: '', name: '', startTime: '18:00', endTime: '09:00', dateStart: '', dateEnd: '', timezone: 'Asia/Shanghai', defaultOverflowPolicy: 'pause', enabled: true };
    }

    function ManagerModal(props) {
      const { runner, t } = props;
      const snapshot = useSyncExternalStore(runner.subscribe, runner.getSnapshot, runner.getSnapshot);
      const open = snapshot.managerOpen;
      const executors = snapshot.status?.executors ?? [];
      const [draft, setDraft] = useState(null);
      const [error, setError] = useState(null);
      const [formError, setFormError] = useState(null);
      const [saving, setSaving] = useState(false);
      const [confirmingId, setConfirmingId] = useState(null);
      const dialogRef = useRef(null);

      useEffect(() => {
        if (!open) {
          setDraft(null);
          setError(null);
          setFormError(null);
          setConfirmingId(null);
        }
      }, [open]);

      // Keyboard users need a focus target and a way out.
      useEffect(() => {
        if (!open) return undefined;
        const onKey = (event) => {
          if (event.key === 'Escape') runner.setManagerOpen(false);
        };
        window.addEventListener('keydown', onKey);
        const focusTimer = setTimeout(() => dialogRef.current?.focus?.(), 0);
        return () => {
          window.removeEventListener('keydown', onKey);
          clearTimeout(focusTimer);
        };
      }, [open, runner]);

      if (!open) return null;

      const close = () => runner.setManagerOpen(false);

      const save = async () => {
        if (!draft) return;
        setError(null);
        setFormError(null);
        if (!draft.name.trim()) {
          setFormError(t('manager.emptyDraft'));
          return;
        }
        if (!TIME_PATTERN.test(draft.startTime) || !TIME_PATTERN.test(draft.endTime)) {
          setFormError(t('field.invalidTime'));
          return;
        }
        const dateStart = (draft.dateStart ?? '').trim();
        const dateEnd = (draft.dateEnd ?? '').trim();
        if ((dateStart && !isValidDateString(dateStart)) || (dateEnd && !isValidDateString(dateEnd))) {
          setFormError(t('field.invalidDate'));
          return;
        }
        if (dateStart && dateEnd && dateStart > dateEnd) {
          setFormError(t('manager.dateRangeInvalid'));
          return;
        }
        setSaving(true);
        try {
          const executor = {
            name: draft.name.trim(),
            startTime: draft.startTime,
            endTime: draft.endTime,
            // Empty means unbounded on that side (and clears the bound on update).
            ...(dateStart ? { dateStart } : {}),
            ...(dateEnd ? { dateEnd } : {}),
            timezone: draft.timezone.trim() || 'Asia/Shanghai',
            defaultOverflowPolicy: draft.defaultOverflowPolicy,
            enabled: draft.enabled,
          };
          if (draft.id) await runner.call('update-executor', { executor: { ...executor, id: draft.id } });
          else await runner.call('create-executor', { executor });
          setDraft(null);
        } catch (saveError) {
          setError(saveError instanceof Error ? saveError.message : String(saveError));
        } finally {
          setSaving(false);
        }
      };

      const remove = async (executor) => {
        setConfirmingId(null);
        setSaving(true);
        try {
          await runner.call('delete-executor', { id: executor.id });
          if (draft?.id === executor.id) setDraft(null);
        } catch (removeError) {
          setError(removeError instanceof Error ? removeError.message : String(removeError));
        } finally {
          setSaving(false);
        }
      };

      const toggle = async (executor) => {
        try {
          await runner.call('toggle-executor', { id: executor.id, enabled: !executor.enabled });
        } catch (toggleError) {
          setError(toggleError instanceof Error ? toggleError.message : String(toggleError));
        }
      };

      return createPortal(
        h(
          'div',
          {
            className: 'twr-overlay',
            onMouseDown: (event) => {
              if (event.target === event.currentTarget) close();
            },
          },
          h(
            'div',
            {
              ref: dialogRef,
              tabIndex: -1,
              className: 'twr-modal',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-label': t('manager.title'),
              onKeyDown: (event) => trapTab(event, dialogRef.current),
            },
            h(
              'div',
              { className: 'twr-modal-head' },
              h(
                'div',
                null,
                h('div', { className: 'twr-modal-title' }, t('manager.title')),
                h('div', { className: 'twr-modal-subtitle' }, t('manager.subtitle')),
              ),
              h(
                'button',
                { type: 'button', className: 'twr-icon-button', 'aria-label': t('action.close'), onClick: close },
                h(CloseGlyph),
              ),
            ),
            h(
              'div',
              { className: 'twr-modal-body' },
              h(
                'div',
                { className: 'twr-exec-list' },
                executors.length === 0 ? h('div', { className: 'twr-hint' }, t('executor.none')) : null,
                ...executors.map((executor) =>
                  h(
                    'div',
                    { key: executor.id, className: `twr-exec${draft?.id === executor.id ? ' twr-exec-editing' : ''}` },
                    h('span', { className: `twr-dot twr-dot-${executor.enabled ? (executor.open ? 'open' : 'closed') : 'disabled'}` }),
                    h(
                      'div',
                      { className: 'twr-exec-main' },
                      h('div', { className: 'twr-exec-name' }, executor.name),
                      h('div', { className: 'twr-exec-meta' }, describeExecutor(t, executor)),
                      executor.pendingCount > 0
                        ? h('div', { className: 'twr-exec-meta' }, t('manager.pending').replace('{count}', String(executor.pendingCount)))
                        : null,
                    ),
                    h(
                      'div',
                      { className: 'twr-exec-actions' },
                      h(
                        'button',
                        {
                          type: 'button',
                          role: 'switch',
                          'aria-checked': executor.enabled,
                          className: `twr-switch${executor.enabled ? ' twr-switch-on' : ''}`,
                          'aria-label': `${t('manager.enabled')} · ${executor.name}`,
                          onClick: () => toggle(executor),
                        },
                        h('span', { className: 'twr-switch-knob' }),
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'twr-text-button',
                          onClick: () =>
                            setDraft({
                              id: executor.id,
                              name: executor.name,
                              startTime: executor.startTime,
                              endTime: executor.endTime,
                              dateStart: executor.dateStart ?? '',
                              dateEnd: executor.dateEnd ?? '',
                              timezone: executor.timezone,
                              defaultOverflowPolicy: executor.defaultOverflowPolicy,
                              enabled: executor.enabled,
                            }),
                        },
                        t('action.edit'),
                      ),
                      confirmingId === executor.id
                        ? h(
                            'span',
                            { className: 'twr-confirm', role: 'group', 'aria-label': t('manager.confirmDelete') },
                            h('span', { className: 'twr-confirm-text' }, t('manager.confirmDelete')),
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'twr-text-button twr-text-button-danger',
                                onClick: () => remove(executor),
                              },
                              t('action.delete'),
                            ),
                            h(
                              'button',
                              { type: 'button', className: 'twr-text-button', onClick: () => setConfirmingId(null) },
                              t('action.close'),
                            ),
                          )
                        : h(
                            'button',
                            {
                              type: 'button',
                              className: 'twr-text-button twr-text-button-danger',
                              onClick: () => setConfirmingId(executor.id),
                            },
                            t('action.delete'),
                          ),
                    ),
                  ),
                ),
              ),
              draft
                ? h(
                    'div',
                    { className: 'twr-form' },
                    h('div', { className: 'twr-form-title' }, draft.id ? `${t('action.save')} · ${draft.name}` : t('action.add')),
                    h(Field, {
                      label: t('manager.name'),
                      value: draft.name,
                      placeholder: t('manager.namePlaceholder'),
                      onChange: (value) => setDraft({ ...draft, name: value }),
                    }),
                    h(
                      'div',
                      { className: 'twr-form-row twr-form-row-times' },
                      h(TimeWheel, {
                        label: t('manager.start'),
                        value: draft.startTime,
                        onChange: (value) => setDraft({ ...draft, startTime: value }),
                        t,
                      }),
                      h(TimeWheel, {
                        label: t('manager.end'),
                        value: draft.endTime,
                        onChange: (value) => setDraft({ ...draft, endTime: value }),
                        t,
                      }),
                    ),
                    h('div', { className: 'twr-hint' }, t('wheel.hint')),
                    h(
                      'div',
                      { className: 'twr-form-row' },
                      h(Field, {
                        label: t('manager.dateStart'),
                        type: 'date',
                        value: draft.dateStart ?? '',
                        onChange: (value) => setDraft({ ...draft, dateStart: value }),
                      }),
                      h(Field, {
                        label: t('manager.dateEnd'),
                        type: 'date',
                        value: draft.dateEnd ?? '',
                        onChange: (value) => setDraft({ ...draft, dateEnd: value }),
                      }),
                    ),
                    h('div', { className: 'twr-hint' }, t('manager.dateRangeHint')),
                    h(
                      'div',
                      { className: 'twr-form-row' },
                      h(Field, {
                        label: t('manager.timezone'),
                        value: draft.timezone,
                        onChange: (value) => setDraft({ ...draft, timezone: value }),
                      }),
                      h(
                        'label',
                        { className: 'twr-field' },
                        h('span', { className: 'twr-field-label' }, t('manager.policy')),
                        h(
                          'select',
                          {
                            className: 'twr-input',
                            value: draft.defaultOverflowPolicy,
                            onChange: (event) => setDraft({ ...draft, defaultOverflowPolicy: event.target.value }),
                          },
                          h('option', { value: 'pause' }, t('policy.pause')),
                          h('option', { value: 'continue' }, t('policy.continue')),
                        ),
                      ),
                      h(
                        'label',
                        { className: 'twr-field twr-field-switch' },
                        h('span', { className: 'twr-field-label' }, t('manager.enabled')),
                        h(
                          'button',
                          {
                            type: 'button',
                            role: 'switch',
                            'aria-checked': draft.enabled,
                            className: `twr-switch${draft.enabled ? ' twr-switch-on' : ''}`,
                            onClick: () => setDraft({ ...draft, enabled: !draft.enabled }),
                          },
                          h('span', { className: 'twr-switch-knob' }),
                        ),
                      ),
                    ),
                    h('div', { className: 'twr-hint' }, t('manager.sameTimeHint')),
                    formError ? h('div', { className: 'twr-error', role: 'alert' }, formError) : null,
                    error ? h('div', { className: 'twr-error', role: 'alert' }, `${t('error.prefix')}${error}`) : null,
                    h(
                      'div',
                      { className: 'twr-form-actions' },
                      h(
                        'button',
                        { type: 'button', className: 'twr-text-button', onClick: () => setDraft(null) },
                        t('action.close'),
                      ),
                      h(
                        'button',
                        { type: 'button', className: 'twr-primary', disabled: saving, onClick: save },
                        t('action.save'),
                      ),
                    ),
                  )
                : h(
                    'div',
                    { className: 'twr-form-actions twr-form-actions-end' },
                    error ? h('div', { className: 'twr-error', role: 'alert' }, `${t('error.prefix')}${error}`) : null,
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'twr-primary',
                        onClick: () => {
                          setError(null);
                          setFormError(null);
                          setDraft(emptyDraft());
                        },
                      },
                      t('action.add'),
                    ),
                  ),
            ),
          ),
        ),
        document.body,
      );
    }

    function Field(props) {
      const { label, value, onChange, placeholder, width, type } = props;
      return h(
        'label',
        { className: 'twr-field' },
        h('span', { className: 'twr-field-label' }, label),
        h('input', {
          className: 'twr-input',
          type: type ?? 'text',
          value,
          placeholder,
          autoComplete: 'off',
          spellCheck: false,
          style: width ? { width } : undefined,
          onChange: (event) => onChange(event.target.value),
        }),
      );
    }

    /* ---------------------------------------------------------------- *
     * Styles                                                            *
     * ---------------------------------------------------------------- */

    const STYLES = `
.twr-chip{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 8px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-secondary,#5b6270);font:inherit;font-size:13px;font-weight:500;line-height:20px;cursor:pointer;transition:background .12s ease,color .12s ease}
@media (hover:hover){.twr-chip:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04));color:var(--dsw-alias-label-primary,#111)}}
.twr-chip-active{background:var(--dsw-alias-interactive-bg-active,rgba(0,0,0,.06))}
.twr-chip:focus-visible,.twr-text-button:focus-visible,.twr-option:focus-visible,.twr-icon-button:focus-visible,.twr-switch:focus-visible,.twr-primary:focus-visible,.twr-segment-button:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary,#4d6bfe));outline-offset:1px}
.twr-chip-unknown{color:var(--dsw-alias-state-warn-primary,#d97706)}
.twr-chip-open{color:var(--dsw-alias-brand-primary,#4d6bfe)}
.twr-chip-closed{color:var(--dsw-alias-label-secondary,#5b6270)}
.twr-chip-immediate{color:var(--dsw-alias-label-secondary,#5b6270)}
.twr-chip-label{max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.twr-chip-chevron{display:inline-flex;color:var(--dsw-alias-label-tertiary,#9aa1ad)}
.twr-badge{min-width:16px;height:16px;padding:0 4px;border-radius:8px;background:var(--dsw-alias-brand-primary,#4d6bfe);color:var(--dsw-alias-label-on-color,#fff);font-size:10px;line-height:16px;text-align:center;font-variant-numeric:tabular-nums}
.twr-popover{background:var(--dsw-alias-bg-overlay,#fff);border:0;border-radius:var(--dsw-radius-lg,16px);box-shadow:var(--dsw-elevation-prominent,0 16px 40px rgba(15,23,42,.18));color:var(--dsw-alias-label-primary,#111);overflow:hidden}
.twr-popover-inner{padding:10px;display:flex;flex-direction:column;gap:8px;max-height:min(70vh,520px);overflow:auto}
.twr-popover-title{font-size:11px;font-weight:600;letter-spacing:.02em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary,#7b8290);padding:0 4px}
.twr-option-list{display:flex;flex-direction:column;gap:2px}
.twr-option{display:flex;align-items:flex-start;gap:8px;width:100%;padding:8px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.twr-option:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04))}
.twr-option-on{background:var(--dsw-alias-bg-layer-2,#f3f5f9)}
.twr-option-disabled{opacity:.55;cursor:not-allowed}
.twr-option-body{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}
.twr-option-title{font-size:13px;color:var(--dsw-alias-label-primary,#111)}
.twr-option-desc{font-size:11px;color:var(--dsw-alias-label-tertiary,#7b8290)}
.twr-option-trailing{font-size:11px;color:var(--dsw-alias-label-tertiary,#7b8290);font-variant-numeric:tabular-nums}
.twr-check{color:var(--dsw-alias-brand-primary,#4d6bfe);font-size:12px}
.twr-dot{width:7px;height:7px;border-radius:50%;flex:none;margin-top:5px;background:var(--dsw-alias-label-tertiary,#9aa1ad)}
.twr-dot-open,.twr-dot-running{background:var(--dsw-alias-state-success-primary,#16a34a)}
.twr-dot-waiting{background:var(--dsw-alias-state-warn-primary,#d97706)}
.twr-dot-paused{background:var(--dsw-alias-brand-primary,#4d6bfe)}
.twr-dot-failed{background:var(--dsw-alias-state-error-primary,#dc2626)}
.twr-dot-disabled,.twr-dot-idle{background:var(--dsw-alias-label-tertiary,#9aa1ad)}
.twr-divider{height:1px;background:var(--dsw-alias-border-l1,rgba(0,0,0,.06));margin:2px 0}
.twr-hint{font-size:11px;line-height:1.5;color:var(--dsw-alias-label-tertiary,#7b8290);padding:0 4px}
.twr-hint-strong{color:var(--dsw-alias-label-secondary,#5b6270)}
.twr-error{font-size:11px;line-height:1.5;color:var(--dsw-alias-state-error-primary,#dc2626);padding:0 4px}
.twr-segment{display:flex;gap:2px;padding:2px;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-layer-2,#f3f5f9);margin:0 4px}
.twr-segment-button{flex:1;height:26px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,#5b6270);font:inherit;font-size:12px;cursor:pointer}
.twr-segment-on{background:var(--dsw-alias-bg-overlay,#fff);color:var(--dsw-alias-label-primary,#111);box-shadow:0 1px 2px rgba(15,23,42,.08)}
.twr-text-button{border:0;background:transparent;color:var(--dsw-alias-brand-primary,#4d6bfe);font:inherit;font-size:12px;padding:2px 6px;border-radius:6px;cursor:pointer}
.twr-text-button:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04))}
.twr-text-button-danger{color:var(--dsw-alias-state-error-primary,#dc2626)}
.twr-dock{box-sizing:border-box;flex:none;width:calc(100% - var(--dsh-composer-side-clearance,24px) - var(--dsh-composer-side-clearance,24px));max-width:calc(var(--dsh-composer-card-max-width,880px) - var(--dsh-composer-dock-inset,0px) - var(--dsh-composer-dock-inset,0px));margin:0 auto;border:0.5px solid var(--dsw-alias-border-l1,rgba(0,0,0,.06));border-radius:var(--dsw-radius-lg,16px);background:var(--dsw-specific-menu,var(--dsw-alias-bg-layer-1,#fff));color:var(--dsw-alias-label-primary,#111);overflow:hidden}
.twr-dock-head{display:flex;align-items:center;gap:6px;padding:6px 10px;color:var(--dsw-alias-label-secondary,#5b6270);font-size:11px}
.twr-dock-title{font-weight:600}
.twr-dock-count{min-width:16px;height:16px;padding:0 4px;border-radius:8px;background:var(--dsw-alias-bg-layer-2,#f3f5f9);color:var(--dsw-alias-label-secondary,#5b6270);font-size:10px;line-height:16px;text-align:center}
.twr-dock-toggle{margin-left:auto;color:var(--dsw-alias-label-tertiary,#7b8290)}
.twr-dock-list{display:flex;flex-direction:column;border-top:0.5px solid var(--dsw-alias-border-l1,rgba(0,0,0,.06))}
.twr-dock-list[hidden]{display:none}
.twr-dock-error{padding:6px 10px;font-size:11px;line-height:1.5;color:var(--dsw-alias-state-error-primary,#dc2626);border-top:0.5px solid var(--dsw-alias-border-l1,rgba(0,0,0,.06))}
.twr-dock-clear{margin-left:auto}
.twr-task-failed .twr-task-title{color:var(--dsw-alias-state-error-primary,#dc2626)}
.twr-task-error{font-size:11px;line-height:1.4;color:var(--dsw-alias-state-error-primary,#dc2626);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.twr-task{display:flex;align-items:flex-start;gap:8px;min-height:36px;padding:6px 10px;border-bottom:0.5px solid var(--dsw-alias-border-l1,rgba(0,0,0,.04))}
.twr-task:last-child{border-bottom:0}
.twr-task-main{min-width:0;flex:1}
.twr-task-title{font-size:13px;color:var(--dsw-alias-label-primary,#111);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.twr-task-meta{font-size:11px;color:var(--dsw-alias-label-tertiary,#7b8290);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.twr-task-actions{display:flex;gap:2px;flex:none}
.twr-overlay{position:fixed;inset:0;z-index:70;display:flex;align-items:center;justify-content:center;padding:24px;background:var(--dsw-alias-bg-mask-2,rgba(15,23,42,.32));pointer-events:auto}
.twr-modal{width:min(640px,100%);max-height:min(80vh,720px);display:flex;flex-direction:column;background:var(--dsw-alias-bg-overlay,#fff);color:var(--dsw-alias-label-primary,#111);border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.12));border-radius:var(--dsw-radius-lg,16px);box-shadow:0 24px 64px rgba(15,23,42,.24);overflow:hidden}
.twr-modal-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:16px 18px 12px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.06))}
.twr-modal-title{font-size:15px;font-weight:600}
.twr-modal-subtitle{font-size:12px;color:var(--dsw-alias-label-tertiary,#7b8290);margin-top:4px;line-height:1.5}
.twr-icon-button{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary,#7b8290);cursor:pointer}
.twr-icon-button:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04))}
.twr-modal-body{padding:12px 18px 16px;overflow:auto;display:flex;flex-direction:column;gap:12px}
.twr-exec-list{display:flex;flex-direction:column;gap:4px}
.twr-exec{display:flex;align-items:flex-start;gap:8px;padding:8px;border-radius:var(--dsw-radius-sm,8px)}
.twr-exec:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.03))}
.twr-exec-editing{background:var(--dsw-alias-bg-layer-2,#f3f5f9)}
.twr-exec-main{min-width:0;flex:1}
.twr-exec-name{font-size:13px}
.twr-exec-meta{font-size:11px;color:var(--dsw-alias-label-tertiary,#7b8290)}
.twr-exec-actions{display:flex;align-items:center;gap:4px;flex:none}
.twr-confirm{display:flex;align-items:center;gap:4px;flex-wrap:wrap;justify-content:flex-end;max-width:280px}
.twr-confirm-text{font-size:11px;line-height:1.4;color:var(--dsw-alias-state-error-primary,#dc2626)}
.twr-switch{position:relative;width:32px;height:18px;border-radius:9px;border:0;background:var(--dsw-alias-border-l3,rgba(0,0,0,.18));cursor:pointer;transition:background .12s ease;padding:0}
.twr-switch-on{background:var(--dsw-alias-brand-primary,#4d6bfe)}
.twr-switch-knob{position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:var(--dsw-alias-label-on-color,#fff);transition:transform .12s ease}
.twr-switch-on .twr-switch-knob{transform:translateX(14px)}
.twr-form{display:flex;flex-direction:column;gap:10px;padding:12px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.06));border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-layer-2,#f7f8fa)}
.twr-form-title{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,#5b6270)}
.twr-form-row{display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end}
.twr-form-row-times{gap:16px}
.twr-wheel-group{display:flex;flex-direction:column;gap:4px;flex:none}
.twr-wheel{display:flex;align-items:center;gap:4px}
.twr-wheel-column{position:relative;width:64px;border-radius:var(--dsw-radius-sm,8px);overflow:hidden;background:var(--dsw-alias-bg-overlay,#fff);border:0.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.12))}
.twr-wheel-track{height:140px;overflow-y:auto;overflow-x:hidden;scroll-snap-type:y mandatory;overscroll-behavior:contain;scrollbar-width:none;-webkit-overflow-scrolling:touch;outline:none}
.twr-wheel-track::-webkit-scrollbar{display:none}
.twr-wheel-track:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary,#4d6bfe));outline-offset:-2px;border-radius:inherit}
.twr-wheel-pad{height:56px;flex:none}
.twr-wheel-item{height:28px;line-height:28px;text-align:center;scroll-snap-align:center;scroll-snap-stop:normal;font-size:13px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary,#9aa1ad);cursor:pointer;user-select:none;transition:color .12s ease}
.twr-wheel-item-on{color:var(--dsw-alias-label-primary,#111);font-weight:600}
.twr-wheel-band{position:absolute;left:0;right:0;top:56px;height:28px;border-top:0.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.12));border-bottom:0.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.12));background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04));opacity:.55;pointer-events:none}
.twr-wheel-fade{position:absolute;left:0;right:0;height:34px;pointer-events:none}
.twr-wheel-fade-top{top:0;background:linear-gradient(to bottom,var(--dsw-alias-bg-overlay,#fff),transparent)}
.twr-wheel-fade-bottom{bottom:0;background:linear-gradient(to top,var(--dsw-alias-bg-overlay,#fff),transparent)}
.twr-wheel-colon{font-size:13px;color:var(--dsw-alias-label-tertiary,#9aa1ad);padding-bottom:2px}
.twr-field{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1}
.twr-field-label{font-size:11px;color:var(--dsw-alias-label-tertiary,#7b8290)}
.twr-field-switch{flex:none}
.twr-input{height:28px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.12));border-radius:6px;background:var(--dsw-alias-bg-overlay,#fff);color:var(--dsw-alias-label-primary,#111);font:inherit;font-size:12px;min-width:0}
.twr-input:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary,#4d6bfe));outline-offset:-1px}
.twr-modal:focus{outline:none}
.twr-popover-inner:focus{outline:none}
.twr-form-actions{display:flex;gap:8px;align-items:center;justify-content:flex-end}
.twr-form-actions-end{margin-top:4px}
.twr-primary{height:28px;padding:0 14px;border:0;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-brand-primary,#4d6bfe);color:var(--dsw-alias-label-on-color,#fff);font:inherit;font-size:12px;cursor:pointer}
.twr-primary:disabled{opacity:.6;cursor:progress}
`;

    /* ---------------------------------------------------------------- *
     * Plugin                                                            *
     * ---------------------------------------------------------------- */

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const runner = createHostStore();

        ctx.effect(
          () => ctx.locale.register(NS, { zh, en }),
          'timewindow-runner: dictionaries',
        );

        ctx.effect(() => {
          const tag = document.createElement('style');
          tag.setAttribute('data-plugin', '@local/dsh-timewindow-runner');
          tag.textContent = STYLES;
          document.head.append(tag);
          return () => tag.remove();
        }, 'timewindow-runner: styles');

        ctx.effect(
          () =>
            ctx.slots.inject('conversation.input.left', () =>
              ctx.slots.register(
                {
                  name: 'conversation.input.left',
                  id: 'timewindow-runner-selector',
                  order: 30,
                  locale: NS,
                  inject: () => ({ runner }),
                },
                ExecutorChip,
              ),
            ),
          'timewindow-runner: executor chip',
        );

        ctx.effect(
          () =>
            ctx.slots.inject('conversation.input.dock', () =>
              ctx.slots.register(
                {
                  name: 'conversation.input.dock',
                  id: 'timewindow-runner-queue',
                  // Above every shipped dock: the shipped goal and queue panels
                  // tuck under the composer card with a negative bottom margin,
                  // so nothing may be inserted between them and the card.
                  order: -10,
                  locale: NS,
                  inject: () => ({ runner }),
                },
                QueueDock,
              ),
            ),
          'timewindow-runner: queue dock',
        );

        ctx.effect(
          () =>
            ctx.slots.inject('shell.overlay', () =>
              ctx.slots.register(
                {
                  name: 'shell.overlay',
                  id: 'timewindow-runner-manager',
                  order: 120,
                  locale: NS,
                  inject: () => ({ runner }),
                },
                ManagerModal,
              ),
            ),
          'timewindow-runner: manager modal',
        );
      },
    };
  },
});