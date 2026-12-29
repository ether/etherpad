# Plugin framework

The plugin framework loads plugins and calls their hook functions. It lives in
`src/static/js/pluginfw/`. On the server, require it through Etherpad's package
name, `ep_etherpad-lite`:

```js
const hooks = require('ep_etherpad-lite/static/js/pluginfw/hooks');
const plugins = require('ep_etherpad-lite/static/js/pluginfw/plugins');
const pluginDefs = require('ep_etherpad-lite/static/js/pluginfw/plugin_defs');
```

Client-side code in Etherpad itself uses relative paths, for example
`require('./pluginfw/hooks')`.

To learn how a plugin registers hook functions and what they may return, read
[Hooks](./hooks_overview.md). For the hooks Etherpad calls, see
[server-side hooks](./hooks_server-side.md) and
[client-side hooks](./hooks_client-side.md).

## hooks

`hooks` calls the functions that plugins registered for a hook. Every function
takes a hook name and a `context` object. The context is passed unchanged to
each hook function; `null` or `undefined` becomes `{}`.

Each hook function's value is normalised to an array: `undefined` becomes `[]`,
an array stays as it is, and any other value (including `null`) is wrapped as
`[value]`. Functions that call all hook functions then flatten the results one
level into a single array.

| Function | Runs hook functions | Returns |
| --- | --- | --- |
| `aCallAll(hookName, context)` | all, at the same time | `Promise` of the flattened results |
| `callAllSerial(hookName, context)` | all, one at a time, in order | `Promise` of the flattened results |
| `aCallFirst(hookName, context, cb, predicate)` | one at a time until one gives a value | `Promise` of that value, or `[]` |
| `callAll(hookName, context)` | all, synchronously | the flattened results (deprecated) |
| `callFirst(hookName, context)` | synchronously until one gives a value | that value, or `[]` (deprecated) |

Use the asynchronous functions in new code. Hook functions called through them
may be `async`, return a `Promise`, or use the callback.

### hooks.aCallAll(hookName, context)

Calls every hook function registered for `hookName` at the same time and waits
for all of them. Resolves to the flattened array of their values. If any hook
function throws or rejects, the returned `Promise` rejects.

```js
const results = await hooks.aCallAll('padLoad', {pad});
```

An optional third argument, a Node-style callback `(err, value)`, is still
accepted but is deprecated.

### hooks.callAllSerial(hookName, context)

Like `aCallAll()`, but calls the hook functions one at a time, in plugin order,
and waits for each one before starting the next. Use it only when the order
matters or the functions must not run at the same time.

```js
const results = await hooks.callAllSerial('myHook', {value: 1});
```

### hooks.aCallFirst(hookName, context, cb = null, predicate = null)

Calls the hook functions one at a time and stops at the first one whose
normalised value satisfies `predicate`. By default the predicate accepts any
non-empty array, so the first hook function that returns something other than
`undefined` or `[]` wins. Resolves to that value, or to `[]` if none matched.

```js
const [fileName] = await hooks.aCallFirst('exportFileName', padId);
```

`cb` is a deprecated Node-style callback. Pass `null` for it when you give a predicate, for example:

```js
const result = await hooks.aCallFirst('preAuthorize', context, null,
    (val) => val.length > 0 && val[0] != null);
```

### hooks.callAll(hookName, context)

Deprecated: use `aCallAll()` or `callAllSerial()`.

Calls every hook function synchronously, one at a time, and returns the
flattened array of their values. Hook functions must give their value
synchronously; returning a `Promise` is an error and is logged.

```js
const extraClasses = hooks.callAll('aceAttribsToClasses', {linestylefilter, key, value});
```

### hooks.callFirst(hookName, context)

Deprecated: use `aCallFirst()`.

The synchronous version of `aCallFirst()` with the default predicate.

### hooks.deprecationNotices

Maps a hook name to a deprecation message. When a plugin registers a function
for that hook, Etherpad logs a warning once per function:

```js
hooks.deprecationNotices.fooBar = 'use the newSpiffy hook instead';
```

### Mistakes the framework reports

The framework logs an error when a hook function:

- gives a value twice, for example calls the callback and also returns a value.
  If the two values differ, it also throws.
- takes three parameters (so it has a callback) but neither calls the callback
  nor returns a value, when called synchronously.
- returns a `Promise` to a synchronous caller (`callAll()` or `callFirst()`).

Etherpad decides whether a hook function uses the callback from its number of
declared parameters. A wrapper such as `(...args) => real(...args)` reports
zero, so set its length to match:

```js
Object.defineProperty(wrapper, 'length', {value: real.length});
```

## plugins

`plugins` finds the installed plugins and loads their hook functions. It is
server-side only.

### plugins.update()

Async. Lists the installed `ep_*` packages, plus Etherpad itself, and reads each
package's `ep.json`. It sorts the parts by their `pre` and `post` lists,
loads every hook function named in the parts' `hooks`, and stores the result in
`plugin_defs`. It then calls each plugin's `init_<pluginName>` hook with
`{logger}`.

Etherpad calls `update()` at startup and after a plugin is installed or
removed. Plugins rarely need to call it.

A hook function is named in `ep.json` as `"path/to/file:functionName"`. The path
is relative to the plugin's folder. If you leave out `:functionName`, the hook
name is used as the function name.

### Other functions

- `plugins.prefix` is `'ep_'`, the prefix every plugin package name must have.
- `plugins.getPlugins()` returns the names of the loaded plugins.
- `plugins.getParts()` returns the full names (`plugin/part`) of the loaded
  parts, in load order.
- `plugins.getHooks(hookSetName)` returns a `Map` from hook name to plugin name
  to part name to hook function name. `hookSetName` is `'hooks'` (server) or
  `'client_hooks'` (client).
- `plugins.formatPlugins()`, `plugins.formatParts()` and
  `plugins.formatHooks(hookSetName, html)` return the same information as
  text, or HTML when `html` is true.

In the browser, `src/static/js/pluginfw/client_plugins.ts` does the same job as
`plugins.update()` for the parts' `client_hooks`.

## plugin_defs

`plugin_defs` holds the data that `plugins.update()` (server) or
`client_plugins` (browser) loaded:

- `hooks`: maps a hook name to a list of hook objects. Each has `hook_name`,
  `hook_fn` (the function), `hook_fn_name` (`file:functionName`) and `part` (the
  `ep.json` part that registered it).
- `loaded`: `true` once plugins have been loaded.
- `parts`: the `ep.json` parts, sorted by `pre` and `post`.
- `plugins`: maps a plugin name to its `ep.json` contents. Each part also gets
  `plugin` and `full_name`; on the server, `package` has the plugin's `version`,
  `path` and `realPath`.

```js
const pluginDefs = require('ep_etherpad-lite/static/js/pluginfw/plugin_defs');
const hasComments = 'ep_comments_page' in pluginDefs.plugins;
```
