import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('./client.js', import.meta.url), 'utf8');

test('rewritten client registers three slots and a strict status contract', () => {
  let plugin;
  const window = { __ModuleLoader__: { load: entry => { plugin = entry.factory(() => ({})); } } };
  vm.runInNewContext(source, { window });
  const entries = new Map();
  const api = {};
  let mounted;
  const slots = {
    inject: (_, register) => register(),
    register: (entry, view) => entries.set(entry.name, { ...entry, view }),
  };
  plugin.apply({
    effect: fn => { fn(); },
    locale: { register() {}, bind: () => () => 'SpannerCG' },
    remote: { $mount: async contract => { mounted = contract; } },
    inject: (_, mount) => mount({ slots, remote: { spannercg: api } }),
  });
  const sidebar = entries.get('sidebar.panellist');
  assert.equal(sidebar.label(), 'SpannerCG');
  assert.equal(sidebar.id, 'dsh-spannercg');
  assert.equal(entries.get('main').key, sidebar.id);
  for (const name of ['main', 'settings.section']) {
    assert.equal(entries.get(name).inject().api, api);
    assert.equal(typeof entries.get(name).view, 'function');
  }
  const status = mounted.descriptors[0].result.schema;
  const valid = { version: '0.1.19', endpoint: '127.0.0.1:15000', transport: 'loopback',
    connected: true, repos: 'demo', checkedAt: 1, lastSuccessAt: 1, catalogCached: true };
  assert.equal(status.parse(valid), valid);
  for (const invalid of [null, {}, { ...valid, transport: 'lan' }, { ...valid, catalogCached: 'yes' },
    { ...valid, checkedAt: null }, { ...valid, lastSuccessAt: NaN }, { ...valid, lastSuccessAt: undefined }]) {
    assert.throws(() => status.parse(invalid), error => error.name === 'TypeError');
  }
});

test('rewrite shows cached status and bounded error states without hanging', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let plugin;
  const hooks = [];
  let cursor = 0;
  let dirty = false;
  const react = {
    createElement(type, props, ...children) {
      if (typeof type === 'function') return type({ ...props, children });
      return { type, props: { ...props, children } };
    },
    useId: () => 'dashboard-id',
    useRef(initial) {
      const i = cursor++;
      return hooks[i] ??= { current: initial };
    },
    useState(initial) {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = typeof initial === 'function' ? initial() : initial;
      return [hooks[i], value => {
        const next = typeof value === 'function' ? value(hooks[i]) : value;
        if (!Object.is(next, hooks[i])) { hooks[i] = next; dirty = true; }
      }];
    },
    useEffect(fn) {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = fn();
    },
  };
  const window = { __ModuleLoader__: { load: entry => { plugin = entry.factory(name => {
    assert.equal(name, 'react');
    return react;
  }); } } };
  vm.runInNewContext(source, { window, setTimeout, clearTimeout });
  const pending = [];
  const explores = [];
  const api = {
    status: () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
    explore: () => new Promise((resolve, reject) => explores.push({ resolve, reject })),
  };
  const entries = new Map();
  const slots = { inject: (_, register) => register(), register: (entry, view) => entries.set(entry.name, { ...entry, view }) };
  const words = {
    title: 'SpannerCG', badge: 'CODE GRAPH · LOCAL OMNI', online: '在线', offline: '离线',
    loading: '正在连接 Omni…', refreshing: '正在刷新仓库…', refresh: '刷新',
    cached: '仓库目录来自最近成功缓存', timeout: '请求超时，请稍后刷新重试。', help: '检查隧道', rpcFailed: '后台调用失败',
    enterSymbol: '仓库已选好，请输入符号名', missingSymbol: '缺少要查询的符号名', querying: '正在查询代码图…',
    search: '查询', resultTitle: '定义与相邻关系', noResult: '没有结果',
  };
  plugin.apply({
    effect: fn => fn(),
    locale: { register() {}, bind: () => key => words[key] ?? key },
    remote: { $mount: async contract => { plugin.contract = contract; } },
    inject: (_, mount) => mount({ slots, remote: { spannercg: api } }),
  });
  const props = entries.get('settings.section').inject();
  let tree;
  const render = () => { cursor = 0; dirty = false; tree = entries.get('settings.section').view(props); };
  async function flush() {
    for (let i = 0; i < 8; i++) { await new Promise(resolve => setImmediate(resolve)); if (dirty) render(); }
  }
  function collect(node, result = { text: [], buttons: [], times: [], style: [], forms: [], inputs: [] }) {
    if (node == null || node === false || node === true) return result;
    if (Array.isArray(node)) { node.forEach(child => collect(child, result)); return result; }
    if (typeof node !== 'object') { result.text.push(String(node)); return result; }
    if (node.type === 'style') { result.style.push(...node.props.children); return result; }
    if (node.type === 'button') result.buttons.push(node);
    if (node.type === 'form') result.forms.push(node);
    if (node.type === 'input') result.inputs.push(node);
    if (node.type === 'time') result.times.push(node);
    collect(node.props?.children ?? [], result);
    return result;
  }
  const text = node => collect(node).text.join(' ');
  const button = (view, label) => view.buttons.find(item => text(item).trim() === label);

  render();
  assert.equal(pending.length, 1);
  assert.equal(tree.props['data-spannercg-ui'], 'rewrite-2');
  assert.match(text(tree), /CODE GRAPH · LOCAL OMNI/);
  assert.match(text(tree), /正在连接 Omni/);

  const online = { version: '0.1.19', endpoint: '127.0.0.1:15000', transport: 'loopback',
    connected: true, repos: 'demo', checkedAt: 1700000000000, lastSuccessAt: 1700000000000, catalogCached: true };
  pending[0].resolve({ ok: true, value: online });
  await flush();
  let view = collect(tree);
  assert.match(view.text.join(' '), /在线/);
  assert.match(view.text.join(' '), /仓库目录来自最近成功缓存/);
  assert.equal(view.times.length, 2);
  assert.equal(view.times[0].props.dateTime, new Date(1700000000000).toISOString());
  let repoButton = view.buttons.find(item => item.props['data-repo'] === 'demo');
  assert.equal(repoButton.props.disabled, false);
  repoButton.props.onClick();
  render();
  view = collect(tree);
  assert.match(view.text.join(' '), /仓库已选好，请输入符号名/);
  assert.equal(view.inputs.find(item => item.props.name === 'query').props.value, 'repo:demo ');
  assert.equal(view.buttons.find(item => item.props.type === 'submit').props.disabled, true);
  view.forms[0].props.onSubmit({ preventDefault() {} });
  await flush();
  assert.equal(explores.length, 0, 'a repository prefix without a symbol never reaches the backend');
  assert.match(text(tree), /缺少要查询的符号名/);
  view = collect(tree);
  view.inputs.find(item => item.props.name === 'query').props.onChange({ target: { value: 'repo:demo invoice_total' } });
  render();
  view = collect(tree);
  assert.equal(view.buttons.find(item => item.props.type === 'submit').props.disabled, false);
  view.forms[0].props.onSubmit({ preventDefault() {} });
  assert.equal(explores.length, 1);
  render();
  assert.match(text(tree), /正在查询代码图/);
  explores[0].resolve({ ok: true, value: 'function invoice_total  math.py:4\ninvoice_total —calls→ double_value  math.py:4' });
  await flush();
  view = collect(tree);
  assert.match(view.text.join(' '), /invoice_total —calls→ double_value/);

  button(view, '刷新').props.onClick();
  assert.equal(pending.length, 2);
  render();
  assert.match(text(tree), /正在刷新仓库/);
  pending[1].resolve({ ok: true, value: { version: '0.1.19', endpoint: '127.0.0.1:15000', transport: 'loopback',
    connected: false, repos: '', error: 'Omni 查询超时。', checkedAt: 1700000010000,
    lastSuccessAt: 1700000000000, catalogCached: true } });
  await flush();
  view = collect(tree);
  assert.match(view.text.join(' '), /离线/);
  assert.match(view.text.join(' '), /仓库目录来自最近成功缓存/);
  assert.equal(view.times.length, 2);
  assert.equal(view.times[0].props.dateTime, new Date(1700000010000).toISOString());
  repoButton = view.buttons.find(item => item.props['data-repo'] === 'demo');
  assert.equal(repoButton.props.disabled, true);
  assert.equal(view.buttons.find(item => item.props.type === 'submit').props.disabled, true);

  const retry = button(view, '刷新');
  assert.equal(retry.props.disabled, false);
  retry.props.onClick();
  assert.equal(pending.length, 3);
  render();
  assert.match(text(tree), /正在刷新仓库/);
  t.mock.timers.tick(25000);
  await flush();
  view = collect(tree);
  assert.match(view.text.join(' '), /请求超时，请稍后刷新重试/);
  assert.match(view.text.join(' '), /离线/);
  assert.equal(button(view, '刷新').props.disabled, false);

  t.mock.timers.tick(3000);
  assert.equal(pending.length, 4);
  render();
  assert.match(text(tree), /正在刷新仓库/);
  pending[3].resolve({ ok: false, error: { code: 'gateway/internal', message: 'host unavailable' } });
  await flush();
  view = collect(tree);
  assert.match(view.text.join(' '), /后台调用失败 \(gateway\/internal\): host unavailable/);
  assert.equal(view.times.length, 2, 'previous cached timestamps remain visible after a transport failure');
  t.mock.timers.tick(6000);
  assert.equal(pending.length, 5, 'automatic recovery backs off and retries');
  pending[4].resolve({ ok: true, value: { ...online, checkedAt: 1700000020000, lastSuccessAt: 1700000020000 } });
  await flush();
  view = collect(tree);
  assert.match(view.text.join(' '), /在线/);
  assert.equal(view.buttons.find(item => item.props['data-repo'] === 'demo').props.disabled, false);
});
