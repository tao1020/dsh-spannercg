window.__ModuleLoader__.load({
  id: 'dsh-spannercg',
  factory(require) {
    const { createElement: h, useEffect, useId, useRef, useState } = require('react');
    const NS = 'dsh-spannercg.dashboard';
    const WATCHDOG_MS = 25000;

    const zh = {
      title: 'SpannerCG',
      badge: 'CODE GRAPH · LOCAL OMNI',
      online: '在线',
      offline: '离线',
      loading: '正在连接 Omni…',
      refreshing: '正在刷新仓库…',
      querying: '正在查询代码图…',
      refresh: '刷新',
      search: '查询',
      queryLabel: '查询代码符号',
      queryHint: '点击上方仓库会填入 repo: 前缀；随后在同一输入框的仓库 ID 后输入符号名，例如 repo:sample invoice_total。只有一个仓库时可直接输入符号名。按名称精确匹配，不区分大小写。',
      enterSymbol: '仓库已选好。请在仓库前缀后输入要查询的符号名，例如 invoice_total。',
      missingSymbol: '已选择仓库，但还需要输入要查询的符号名，例如 invoice_total。',
      chooseRepo: '当前有多个仓库，请先点击上方的一个仓库，再输入符号名。',
      resultTitle: '定义与相邻关系',
      noResult: '没有结果，请检查符号名和索引。',
      failed: '查询失败',
      timeout: '请求超时，请稍后刷新重试。',
      invalid: '返回的数据格式不正确',
      noResult: '后台没有返回结果。',
      rpcFailed: '后台调用失败',
      transport: '连接方式',
      loopback: '本机回环转发',
      checked: '最近检查',
      lastSuccess: '最近成功',
      never: '尚未成功',
      cached: '当前展示主机缓存的仓库目录，后台正在刷新最新列表；符号查询仍会校验对应索引已就绪。',
      repos: '可查询仓库',
      empty: '没有已就绪的仓库。',
      help: '确认本机 Omni 或 SSH 隧道正在运行。此插件只读并只连接本机回环；离线时请直接使用文件读取和 grep。',
    };
    const en = {
      title: 'SpannerCG',
      badge: 'CODE GRAPH · LOCAL OMNI',
      online: 'Online',
      offline: 'Offline',
      loading: 'Connecting to Omni…',
      refreshing: 'Refreshing repositories…',
      querying: 'Querying code graph…',
      refresh: 'Refresh',
      search: 'Search',
      queryLabel: 'Query a code symbol',
      queryHint: 'Click a repository above to insert its repo: prefix, then type the symbol after the ID in the same field, for example repo:sample invoice_total. With a single repository, enter just the symbol. Names match exactly, ignoring case.',
      enterSymbol: 'Repository selected. Type the symbol to look up after its prefix, for example invoice_total.',
      missingSymbol: 'A repository is selected, but the symbol name is still missing. Add it after the prefix, for example invoice_total.',
      chooseRepo: 'Multiple repositories are available. Click one above first, then enter its symbol name.',
      resultTitle: 'Definitions and adjacent relationships',
      noResult: 'No results. Check the symbol name and index.',
      failed: 'Query failed',
      timeout: 'The request timed out. Refresh and try again.',
      invalid: 'The returned data has an invalid format',
      noResult: 'The host returned no result.',
      rpcFailed: 'Host call failed',
      transport: 'Transport',
      loopback: 'Local loopback forward',
      checked: 'Last checked',
      lastSuccess: 'Last success',
      never: 'Never',
      cached: 'Showing the host-cached repository list while it refreshes in the background. Symbol queries still verify that their index is ready.',
      repos: 'Searchable repositories',
      empty: 'No ready repositories.',
      help: 'Check that local Omni or the SSH tunnel is running. This plugin is read-only and connects over loopback only; when offline, use file reads and grep directly.',
    };

    function codec(name, valid, t) {
      const schema = { parse(value) {
        if (!valid(value)) throw new TypeError(t('invalid'));
        return value;
      } };
      return { mode: 'strict', typeSymbol: `dsh-spannercg#${name}`, schema, create: () => schema };
    }

    function contract(t) {
      const string = value => typeof value === 'string';
      const timestamp = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
      const text = codec('Text', string, t);
      const status = codec('Status', value => value && string(value.version) && string(value.endpoint) &&
        value.transport === 'loopback' && typeof value.connected === 'boolean' && string(value.repos) &&
        timestamp(value.checkedAt) && (value.lastSuccessAt === null || timestamp(value.lastSuccessAt)) &&
        (value.catalogCached === undefined || typeof value.catalogCached === 'boolean') &&
        (value.error === undefined || string(value.error)), t);
      return {
        package: 'dsh-spannercg',
        descriptors: [
          { id: 'dsh-spannercg#spannercg/status', service: 'spannercg', namespace: 'spannercg',
            method: 'status', invocation: { kind: 'direct' }, parameters: [], result: status },
          { id: 'dsh-spannercg#spannercg/explore', service: 'spannercg', namespace: 'spannercg',
            method: 'explore', invocation: { kind: 'direct' },
            parameters: [{ name: 'query', wire: 'query', source: 'json', codec: text }], result: text },
        ],
      };
    }

    function unwrap(result, t) {
      if (!result || typeof result !== 'object') throw new Error(t('noResult'));
      if (!result.ok) {
        const failure = result.error ?? {};
        const code = failure.code ?? 'unknown';
        throw new Error(failure.message ? `${t('rpcFailed')} (${code}): ${failure.message}` : `${t('rpcFailed')} (${code})`);
      }
      return result.value;
    }

    const css = `
      .scg-page {color:var(--dsw-alias-label-primary);line-height:1.6;max-width:980px;margin-inline:auto;padding:22px 22px 40px;overflow-wrap:anywhere}
      .scg-head {display:flex;align-items:flex-start;justify-content:space-between;gap:16px;margin-bottom:16px}
      .scg-kicker {display:inline-block;font-size:12px;font-weight:700;letter-spacing:.09em;color:var(--dsw-alias-brand-primary);margin-bottom:4px}
      .scg-page h1 {font-size:28px;line-height:1.2;margin:0 0 6px;letter-spacing:-.02em}
      .scg-page h2 {font-size:16px;line-height:1.35;margin:0 0 10px}
      .scg-card {border:1px solid var(--dsw-alias-border-l2);border-radius:14px;background:var(--dsw-alias-bg-layer-1);padding:16px 18px;margin:14px 0}
      .scg-live {display:flex;align-items:center;gap:8px;font-weight:700;font-size:16px}
      .scg-live-pass {color:var(--dsw-alias-state-success-primary)}
      .scg-live-fail {color:var(--dsw-alias-state-error-primary)}
      .scg-dot {width:9px;height:9px;border-radius:50%;background:currentColor;box-shadow:0 0 0 4px color-mix(in srgb,currentColor 16%,transparent)}
      .scg-detail {color:var(--dsw-alias-label-secondary);font-size:13px;margin:6px 0 0}
      .scg-detail code {color:var(--dsw-alias-label-primary);font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}
      .scg-alert {margin:10px 0 0;color:var(--dsw-alias-state-error-primary);font-weight:600}
      .scg-cache-note {margin:10px 0 0;padding:9px 11px;border-radius:9px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:13px}
      .scg-progress {display:block;width:100%;height:4px;margin:12px 0 0;accent-color:var(--dsw-alias-brand-primary)}
      .scg-repos {display:flex;flex-wrap:wrap;gap:8px;max-height:190px;overflow:auto;padding:2px 2px 4px}
      .scg-chip {font:12px/1.35 ui-monospace,SFMono-Regular,Menlo,monospace;padding:6px 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);cursor:pointer}
      .scg-chip:hover:not(:disabled) {background:var(--dsw-alias-bg-layer-2);border-color:var(--dsw-alias-brand-primary)}
      .scg-page button:focus-visible,.scg-page input:focus-visible {outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
      .scg-page button:disabled {cursor:default;opacity:.52}
      .scg-button {font:inherit;font-weight:600;padding:7px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:9px;background:var(--dsw-alias-bg-layer-1);color:inherit;cursor:pointer}
      .scg-button:hover:not(:disabled) {background:var(--dsw-alias-bg-layer-2)}
      .scg-button-primary {border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}
      .scg-search-row {display:flex;align-items:stretch;gap:8px}
      .scg-search-row input {flex:1 1 18rem;min-width:0;font:inherit;font-size:16px;color:inherit;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:10px 12px}
      .scg-label {display:block;font-weight:700;margin-bottom:7px}
      .scg-hint {color:var(--dsw-alias-label-secondary);font-size:13px;margin:7px 0 0}
      .scg-result {white-space:pre-wrap;overflow-wrap:anywhere;user-select:text;padding:14px 16px;margin:12px 0 0;border-radius:10px;background:var(--dsw-alias-bg-layer-2);font:13px/1.7 ui-monospace,SFMono-Regular,Menlo,monospace}
      .scg-empty {color:var(--dsw-alias-label-secondary);margin:0;font-size:13px}
      @media(pointer:coarse){.scg-page button,.scg-search-row input{min-height:48px}}
      @media(max-width:640px){.scg-page{padding:16px 12px 32px}.scg-search-row{align-items:stretch;flex-direction:column}.scg-button{min-height:44px}}
    `;

    function Dashboard({ api, t }) {
      const inputId = useId();
      const inputRef = useRef(null);
      const generation = useRef(0);
      const recovery = useRef(null);
      const retryDelay = useRef(3000);
      const [status, setStatus] = useState(null);
      const [phase, setPhase] = useState('loading');
      const [query, setQuery] = useState('');
      const [answer, setAnswer] = useState(null);

      function bounded(request) {
        let timer;
        const work = Promise.resolve(request());
        const expiry = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(t('timeout'))), WATCHDOG_MS);
        });
        return Promise.race([work, expiry]).finally(() => clearTimeout(timer));
      }

      function scheduleRecovery() {
        if (recovery.current) return;
        const delay = retryDelay.current;
        retryDelay.current = Math.min(30000, retryDelay.current * 2);
        recovery.current = setTimeout(() => {
          recovery.current = null;
          void loadStatus(true);
        }, delay);
      }

      async function loadStatus(auto = false) {
        if (recovery.current) {
          clearTimeout(recovery.current);
          recovery.current = null;
        }
        if (!auto) retryDelay.current = 3000;
        const ticket = ++generation.current;
        setPhase(current => status ? 'refreshing' : current === 'loading' ? 'loading' : 'refreshing');
        try {
          const value = unwrap(await bounded(() => api.status()), t);
          if (!value || typeof value !== 'object') throw new Error(t('noResult'));
          if (ticket !== generation.current) return;
          setStatus(previous => {
            if (value.connected || value.repos || !previous?.repos) return value;
            return { ...value, repos: previous.repos, lastSuccessAt: value.lastSuccessAt ?? previous.lastSuccessAt ?? null };
          });
          if (value.connected) retryDelay.current = 3000;
          else if (value.catalogCached) scheduleRecovery();
        } catch (error) {
          if (ticket !== generation.current) return;
          const message = error?.message || String(error);
          setStatus(previous => ({
            version: previous?.version || '', endpoint: previous?.endpoint || '', transport: 'loopback',
            connected: false, repos: previous?.repos || '', error: message, checkedAt: Date.now(),
            lastSuccessAt: previous?.lastSuccessAt ?? null, catalogCached: previous?.catalogCached === true,
          }));
          if (status?.catalogCached || status?.repos) scheduleRecovery();
        } finally {
          if (ticket === generation.current) setPhase('idle');
        }
      }

      useEffect(() => {
        void loadStatus();
        return () => {
          generation.current++;
          if (recovery.current) {
            clearTimeout(recovery.current);
            recovery.current = null;
          }
        };
      }, [api]);

      async function search(event) {
        event.preventDefault();
        const q = query.trim();
        if (!q || phase !== 'idle' || !status?.connected) return;
        if (/^repo:\S+$/.test(q)) {
          setAnswer({ query: q, error: t('missingSymbol'), input: true });
          inputRef.current?.focus();
          return;
        }
        if (!q.startsWith('repo:') && repositories.length > 1) {
          setAnswer({ query: q, error: t('chooseRepo'), input: true });
          inputRef.current?.focus();
          return;
        }
        if (recovery.current) {
          clearTimeout(recovery.current);
          recovery.current = null;
        }
        const ticket = ++generation.current;
        setPhase('querying');
        setAnswer(null);
        try {
          const text = unwrap(await bounded(() => api.explore(q)), t);
          if (typeof text !== 'string') throw new Error(t('invalid'));
          if (ticket === generation.current) setAnswer({ query: q, text });
        } catch (error) {
          if (ticket === generation.current) {
            setAnswer({ query: q, error: error?.message || String(error) });
            void loadStatus();
          }
        } finally {
          if (ticket === generation.current) setPhase('idle');
        }
      }

      const repositories = [...new Set((status?.repos || '').split(/\r?\n/).map(item => item.trim()).filter(Boolean))];
      const truncated = repositories.at(-1) === '… 仅显示前 200 个仓库';
      if (truncated) repositories.pop();
      const busy = phase !== 'idle';
      const online = status?.connected === true;
      const canQuery = online && !busy;
      const hasSymbol = query.trim() !== '' && !/^repo:\S+$/.test(query.trim());
      const liveText = (phase === 'loading' && !status) ? t('loading')
        : phase === 'refreshing' ? t('refreshing') : online ? t('online') : t('offline');
      const clock = ms => h('time', { dateTime: new Date(ms).toISOString() }, new Date(ms).toLocaleString());
      const statusClass = online ? 'scg-live-pass' : status || !busy ? 'scg-live-fail' : '';

      return h('main', { className: 'scg-page', 'data-spannercg-ui': 'rewrite-2' }, h('style', null, css),
        h('header', { className: 'scg-head' },
          h('div', null, h('span', { className: 'scg-kicker' }, t('badge')), h('h1', null, t('title'))),
          h('button', { type: 'button', className: 'scg-button', onClick: () => void loadStatus(), disabled: busy }, t('refresh'))),
        h('section', { className: 'scg-card', 'aria-label': t('title') },
          h('div', { className: `scg-live ${statusClass}`, role: 'status' }, h('span', { className: 'scg-dot', 'aria-hidden': true }), liveText),
          status?.endpoint && h('p', { className: 'scg-detail' },
            h('code', null, status.endpoint), ` · ${t('transport')}: ${t('loopback')} · SpannerCG ${status.version}`),
          status?.checkedAt != null && h('p', { className: 'scg-detail' },
            `${t('checked')}: `, clock(status.checkedAt), ` · ${t('lastSuccess')}: `,
            status.lastSuccessAt === null ? t('never') : clock(status.lastSuccessAt)),
          status?.catalogCached && h('p', { className: 'scg-cache-note' }, t('cached')),
          status?.error && h('p', { className: 'scg-alert', role: 'alert' }, status.error),
          !online && status && h('p', { className: 'scg-detail' }, t('help')),
          busy && h('progress', { className: 'scg-progress', 'aria-label': t(phase) })),
        status && (online || repositories.length > 0) && h('section', { className: 'scg-card', 'aria-label': t('repos') },
          h('h2', null, `${t('repos')} · ${repositories.length}${truncated ? '+' : ''}`),
          repositories.length
            ? h('div', { className: 'scg-repos' }, repositories.map(repo => h('button', {
                key: repo, type: 'button', className: 'scg-chip', 'data-repo': repo, disabled: !canQuery,
                onClick() {
                  const symbol = query.trimStart().replace(/^repo:\S+\s*/, '');
                  setQuery(`repo:${repo} ${symbol}`);
                  setAnswer(symbol.trim() ? null : { error: t('enterSymbol'), input: true });
                  inputRef.current?.focus();
                },
              }, repo))) : h('p', { className: 'scg-empty' }, t('empty'))),
        h('section', { className: 'scg-card' },
          h('form', { onSubmit: search, noValidate: true },
            h('label', { className: 'scg-label', htmlFor: inputId }, t('queryLabel')),
            h('div', { className: 'scg-search-row' },
              h('input', { id: inputId, ref: inputRef, type: 'search', name: 'query', value: query,
                placeholder: 'repo:sample calculateTotal', autoComplete: 'off', autoCorrect: 'off',
                autoCapitalize: 'none', spellCheck: false, enterKeyHint: 'search', 'aria-describedby': `${inputId}-hint`,
                onChange: event => {
                  setQuery(event.target.value);
                  if (answer?.input) setAnswer(null);
                } }),
              h('button', { type: 'submit', className: 'scg-button scg-button-primary', disabled: !canQuery || !hasSymbol },
                phase === 'querying' ? t('querying') : t('search'))),
            h('p', { className: 'scg-hint', id: `${inputId}-hint` }, t('queryHint'))),
          h('div', { 'aria-live': 'polite' }, answer && h('div', null,
            answer.error
              ? (answer.input
                  ? h('p', { className: 'scg-cache-note', role: 'status' }, answer.error)
                  : h('p', { className: 'scg-alert', role: 'alert' }, `${t('failed')}: ${answer.error}`))
              : h('div', null,
                  h('h2', { style: { marginTop: '16px' } }, t('resultTitle')),
                  h('code', { className: 'scg-detail' }, answer.query),
                  h('pre', { className: 'scg-result' }, answer.text.trim() ? answer.text : t('noResult')))))));
    }

    function GraphIcon() {
      return h('svg', { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.8, 'aria-hidden': true },
      h('path', { d: 'M7.5 10.5 16 6M7.5 13.5 16 18' }),
      h('circle', { cx: 5, cy: 12, r: 3 }), h('circle', { cx: 19, cy: 5, r: 3 }), h('circle', { cx: 19, cy: 19, r: 3 }));
    }

    return {
      inject: ['slots', 'remote', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }));
        const t = ctx.locale.bind(NS);
        ctx.effect(async () => await ctx.remote.$mount(contract(t)));
        ctx.inject(['remote.spannercg'], scope => {
          const api = scope.remote.spannercg;
          const id = 'dsh-spannercg';
          const inject = () => ({ api, t });
          scope.slots.inject('settings.section', () => scope.slots.register({
            name: 'settings.section', id, order: 35, locale: NS, label: () => t('title'), inject,
          }, Dashboard));
          scope.slots.inject('main', () => scope.slots.register({
            name: 'main', key: id, locale: NS, inject,
          }, Dashboard));
          scope.slots.inject('sidebar.panellist', () => scope.slots.register({
            name: 'sidebar.panellist', id, order: 7, label: () => t('title'),
          }, GraphIcon));
        });
      },
    };
  },
});
