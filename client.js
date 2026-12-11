/**
 * client.js — billion-context 的设置页独立标签页（web 客户端）。
 *
 * 职责只有一件事：编辑 `forceCompressPlugins`（运算符白名单，见
 * docs/form-spec.md §「关于面板白名单」）。宿主自带的设置表单只会从
 * `AcpPluginConfigSchema` 渲染标量控件，数组字段既没有勾选框也没有列表，
 * 所以这个页面用 `@deepseek-ai/dsh-client-ui-settings` 的 configForms 直接
 * 读写同一个 namespace，UI 自己画。
 *
 * 模块格式遵循 cordis client bundle 契约：
 *   window.__ModuleLoader__.load({ id: <包名>, factory: (require) => module })
 *
 * 依赖（package.json `dsh.client.inject` 已声明）：
 *   @deepseek-ai/cordis, @deepseek-ai/dsh-client-ui-settings,
 *   @deepseek-ai/dsh-client-locale
 *
 * 白名单的匹配口径是「producer 自己写在 source 里的插件名」——不是条目 id，
 * 也不是包目录名。所以复选框列出的是 inventory 的 moduleName（producer 通常
 * 就用自己的包名声明），另配一个手填框兜住两者不一致的插件。
 */
window.__ModuleLoader__.load({
  id: 'billion-context',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    var React = require('react');
    var NS = 'billionContextSettings';

    /**
     * 宿主把 plugin 条目挂在 profile 的 composition 行 id 上。bundle 自带的
     * 行 id 是 `compaction-acp`；用户自己写的同 id 覆盖行仍是这个 id，但
     * `dsh plugin add` 直接安装时也见过以包名为 id 的形态。两个都试，
     * 谁先被 describe() 收录就绑谁（都不在 = 不注册，不留空标签页）。
     */
    var NAMESPACE_CANDIDATES = ['compaction-acp', 'billion-context'];

    var zh = {
      tab: '上下文压缩 (ACP)',
      title: '强制压缩白名单',
      intro: '默认情况下，插件注入的每一帧都受保护——除非它在 source 里声明了 form。这个白名单是运算符的显式覆盖：勾中的插件，其注入帧一律视为可压缩，连它自己声明的 protected 也不算数。',
      warning: '被压掉的帧不会回来。若该插件注入的是累积结论（历史决策、增量结论），勾选等于永久销毁这些信息。不确定就别勾。',
      loading: '正在读取已安装插件…',
      loadFailed: '读取插件清单失败，可手填插件名。',
      retry: '重试',
      groupInstalled: '已安装插件',
      groupManual: '手动添加',
      manualHint: '填插件的 source 插件名（通常等于包名），回车加入。',
      manualPlaceholder: '例如 dsh-subtodo-trace',
      add: '加入',
      empty: '白名单为空：所有插件帧都按各自声明处理（未声明 = 保护）。',
      selected: '已勾选',
      saving: '保存中…',
      saved: '已保存',
      failed: '保存失败：宿主拒绝了这次写入。',
      disabled: '（未启用）',
      count: '共 {n} 个插件',
      remove: '移除',
    };

    var en = {
      tab: 'Context pruning (ACP)',
      title: 'Forced-compress whitelist',
      intro: 'By default every injected frame is protected unless its producer declared a form. This whitelist is the operator override: frames from a checked plugin are always compressible, even if that plugin declared protected.',
      warning: 'Compressed frames do not come back. If a plugin injects accumulated conclusions (decisions, incremental findings), checking it destroys that knowledge permanently. When unsure, leave it unchecked.',
      loading: 'Reading installed plugins…',
      loadFailed: 'Could not read the plugin inventory; you can still type a name.',
      retry: 'Retry',
      groupInstalled: 'Installed plugins',
      groupManual: 'Add manually',
      manualHint: 'Enter the source plugin name (usually the package name) and press Enter.',
      manualPlaceholder: 'e.g. dsh-subtodo-trace',
      add: 'Add',
      empty: 'Whitelist is empty: every frame follows its own declaration (undeclared = protected).',
      selected: 'Checked',
      saving: 'Saving…',
      saved: 'Saved',
      failed: 'Save failed: the host rejected this write.',
      disabled: '(disabled)',
      count: '{n} plugin(s)',
      remove: 'Remove',
    };

    var s = {
      section: { width: '100%', maxWidth: '760px', display: 'flex', flexDirection: 'column', gap: '12px' },
      intro: { margin: 0, color: 'var(--dsw-alias-label-tertiary)', fontSize: '13px', lineHeight: '20px' },
      block: { border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '8px', padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: '10px' },
      blockTitle: { margin: 0, fontSize: '14px', fontWeight: 600 },
      hint: { margin: 0, color: 'var(--dsw-alias-label-tertiary)', fontSize: '12px', lineHeight: '18px' },
      warn: { margin: 0, color: 'var(--dsw-alias-state-warning-primary, var(--dsw-alias-label-secondary))', fontSize: '12px', lineHeight: '18px' },
      row: { display: 'flex', alignItems: 'flex-start', gap: '12px', padding: '4px 0' },
      rowMain: { flex: 1, display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 },
      label: { fontSize: '13px', fontWeight: 500, overflowWrap: 'anywhere' },
      fieldHint: { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)', lineHeight: '16px', overflowWrap: 'anywhere' },
      checkbox: { width: '16px', height: '16px', cursor: 'pointer', marginTop: '2px', flex: 'none' },
      input: { flex: 1, boxSizing: 'border-box', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '6px', padding: '5px 8px', font: 'inherit', fontSize: '13px', background: 'transparent', color: 'var(--dsw-alias-label-primary)' },
      button: { border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '6px', padding: '5px 12px', font: 'inherit', fontSize: '13px', background: 'transparent', color: 'var(--dsw-alias-label-primary)', cursor: 'pointer' },
      chipRow: { display: 'flex', flexWrap: 'wrap', gap: '6px', padding: '2px 0' },
      chip: { display: 'inline-flex', alignItems: 'center', gap: '6px', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '999px', padding: '2px 10px', fontSize: '12px' },
      chipButton: { border: 'none', background: 'transparent', color: 'var(--dsw-alias-label-tertiary)', cursor: 'pointer', font: 'inherit', fontSize: '12px', padding: 0 },
      status: { fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)', minHeight: '18px' },
      empty: { margin: 0, color: 'var(--dsw-alias-label-tertiary)', fontSize: '13px' },
    };

    /** The section body. `scope` is a ConfigForm over the engine's namespace. */
    function WhitelistSection(props) {
      var t = props.t;
      var scope = props.scope;
      var list = props.list;
      var statePair = React.useState({ message: '', busy: false });
      var state = statePair[0];
      var setState = statePair[1];
      var invPair = React.useState({ phase: 'loading', entries: [], error: '' });
      var inv = invPair[0];
      var setInv = invPair[1];
      var draftPair = React.useState('');
      var draft = draftPair[0];
      var setDraft = draftPair[1];

      var snap = scope.getSnapshot();
      var value = snap.value || {};
      var selected = Array.isArray(value.forceCompressPlugins) ? value.forceCompressPlugins : [];

      function loadInventory() {
        setInv({ phase: 'loading', entries: [], error: '' });
        list().then(function (snapshot) {
          var entries = (snapshot && Array.isArray(snapshot.entries)) ? snapshot.entries : [];
          // 同名去重：多个 composition 行可以 import 同一个包，白名单只认名字。
          var seen = {};
          var unique = [];
          for (var i = 0; i < entries.length; i += 1) {
            var entry = entries[i];
            var name = entry && typeof entry.moduleName === 'string' ? entry.moduleName : '';
            if (name === '' || seen[name] === true) continue;
            seen[name] = true;
            unique.push({ name: name, entryId: entry.entryId, enabled: entry.enabled !== false });
          }
          unique.sort(function (a, b) { return a.name < b.name ? -1 : a.name > b.name ? 1 : 0; });
          setInv({ phase: 'ready', entries: unique, error: '' });
        }, function (error) {
          setInv({ phase: 'failed', entries: [], error: String(error && error.message ? error.message : error) });
        });
      }

      React.useEffect(function () {
        // 只在挂载时读一次；设置页重开自然重读。
        loadInventory();
      }, []);

      function write(next) {
        var deduped = [];
        var seen = {};
        for (var i = 0; i < next.length; i += 1) {
          var name = next[i];
          if (typeof name !== 'string') continue;
          var trimmed = name.trim();
          if (trimmed === '' || seen[trimmed] === true) continue;
          seen[trimmed] = true;
          deduped.push(trimmed);
        }
        deduped.sort();
        setState({ message: t('saving'), busy: true });
        var rev = scope.getSnapshot().revision;
        scope.mutate([{ op: 'set', path: ['forceCompressPlugins'], value: deduped }], rev).then(function (ok) {
          setState({ message: ok === false ? t('failed') : t('saved'), busy: false });
        }, function () {
          setState({ message: t('failed'), busy: false });
        });
      }

      function toggle(name, checked) {
        var next = selected.filter(function (item) { return item !== name; });
        if (checked) next.push(name);
        write(next);
      }

      function addDraft() {
        var name = draft.trim();
        if (name === '') return;
        setDraft('');
        if (selected.indexOf(name) === -1) write(selected.concat([name]));
      }

      function renderInstalled() {
        if (inv.phase === 'loading') return React.createElement('p', { style: s.hint }, t('loading'));
        if (inv.phase === 'failed') {
          return React.createElement('div', { style: s.row },
            React.createElement('p', { style: s.hint, key: 'msg' }, t('loadFailed')),
            React.createElement('button', { type: 'button', style: s.button, key: 'retry', onClick: loadInventory }, t('retry')),
          );
        }
        if (inv.entries.length === 0) return React.createElement('p', { style: s.hint }, t('count', { n: 0 }));
        return React.createElement('div', null, inv.entries.map(function (entry) {
          var checked = selected.indexOf(entry.name) !== -1;
          return React.createElement('div', { key: entry.name, style: s.row },
            React.createElement('input', {
              type: 'checkbox',
              style: s.checkbox,
              checked: checked,
              onChange: function (e) { toggle(entry.name, e.target.checked); },
            }),
            React.createElement('div', { style: s.rowMain },
              React.createElement('span', { style: s.label }, entry.name + (entry.enabled ? '' : ' ' + t('disabled'))),
              React.createElement('span', { style: s.fieldHint }, entry.entryId ? String(entry.entryId) : ''),
            ),
          );
        }));
      }

      return React.createElement('div', { style: s.section },
        React.createElement('h3', { style: s.blockTitle }, t('title')),
        React.createElement('p', { style: s.intro }, t('intro')),
        React.createElement('p', { style: s.warn }, t('warning')),

        React.createElement('div', { style: s.block },
          React.createElement('h4', { style: s.blockTitle }, t('groupInstalled')),
          React.createElement('p', { style: s.hint }, t('count', { n: inv.entries.length })),
          renderInstalled(),
        ),

        React.createElement('div', { style: s.block },
          React.createElement('h4', { style: s.blockTitle }, t('groupManual')),
          React.createElement('p', { style: s.hint }, t('manualHint')),
          React.createElement('div', { style: s.row },
            React.createElement('input', {
              type: 'text',
              style: s.input,
              value: draft,
              placeholder: t('manualPlaceholder'),
              onChange: function (e) { setDraft(e.target.value); },
              onKeyDown: function (e) {
                if (e.key === 'Enter') { e.preventDefault(); addDraft(); }
              },
            }),
            React.createElement('button', { type: 'button', style: s.button, onClick: addDraft }, t('add')),
          ),
        ),

        React.createElement('div', { style: s.block },
          React.createElement('h4', { style: s.blockTitle }, t('selected')),
          selected.length === 0
            ? React.createElement('p', { style: s.empty }, t('empty'))
            : React.createElement('div', { style: s.chipRow }, selected.map(function (name) {
              return React.createElement('span', { key: name, style: s.chip },
                name,
                React.createElement('button', {
                  type: 'button',
                  style: s.chipButton,
                  title: t('remove'),
                  onClick: function () { toggle(name, false); },
                }, '×'),
              );
            })),
        ),

        React.createElement('div', { style: s.status }, state.message),
      );
    }

    function apply(ctx) {
      var t = ctx.locale.bind(NS);
      ctx.effect(function () { return ctx.locale.register(NS, { zh: zh, en: en }); }, NS + ':locale');

      // Plugin inventory is an OPTIONAL dependency: without it the tab must
      // still exist (manual entry), but touching `ctx.remote.pluginInventory`
      // without declaring the inject throws synchronously — cordis refuses the
      // property access, it does not return undefined. So the face is acquired
      // through `ctx.inject(...)` (available ⇒ callback runs, missing ⇒ never
      // runs) and the section reads the thunk, which stays null until then.
      var inventory = null
      // NOTE: cordis does NOT imply the parent prefix — injecting
      // `remote.pluginInventory` alone makes `remoteCtx.remote` throw. Both
      // names are listed so the callback can use the same dotted access the
      // official inventory page uses.
      ctx.inject(['remote', 'remote.pluginInventory'], function (remoteCtx) {
        inventory = function () {
          return Promise.resolve().then(function () {
            return remoteCtx.remote.pluginInventory.list()
          }).then(function (result) {
            if (!result || result.ok !== true) {
              throw new Error(result && result.error
                ? result.error.code + ': ' + result.error.message
                : 'pluginInventory.list failed')
            }
            return result.value
          })
        }
        return function () { inventory = null }
      })

      var list = function () {
        if (inventory === null) {
          return Promise.reject(new Error('plugin inventory is not available in this deployment'))
        }
        return inventory()
      };

      ctx.effect(function () {
        return ctx.configForms.whileServed(NAMESPACE_CANDIDATES, function (served) {
          var namespace = null;
          for (var i = 0; i < NAMESPACE_CANDIDATES.length; i += 1) {
            if (served.has(NAMESPACE_CANDIDATES[i])) { namespace = NAMESPACE_CANDIDATES[i]; break; }
          }
          if (namespace === null) return function () {};
          var scope = ctx.configForms.get(namespace);
          var Section = function () {
            React.useSyncExternalStore(
              function (cb) { return scope.subscribe(cb); },
              function () { return scope.getSnapshot(); },
              function () { return scope.getSnapshot(); },
            );
            return React.createElement(WhitelistSection, { t: t, scope: scope, list: list });
          };
          return ctx.slots.inject('settings.section', function () {
            return ctx.slots.register({
              name: 'settings.section',
              id: 'billion-context',
              order: 27,
              label: function () { return t('tab'); },
              locale: NS,
            }, Section);
          });
        });
      }, NS + ':settings-section');
    }

    exports.apply = apply;
    exports.inject = ['slots', 'locale', 'configForms'];
    exports.WhitelistSection = WhitelistSection;
    exports.NAMESPACE_CANDIDATES = NAMESPACE_CANDIDATES;
    return module.exports;
  },
});
