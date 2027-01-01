# Plugins

Etherpad allows you to extend its functionality with plugins. A plugin registers
hooks (functions) for certain events (thus certain features) in Etherpad to
execute its own functionality based on these events.

Publicly available plugins can be found in the npm registry (see
<https://npmjs.org>). Etherpad's naming convention for plugins is to prefix your
plugins with `ep_`. So, e.g. it's `ep_flubberworms`. Thus you can install
plugins from npm, using `pnpm run plugins install ep_flubberworms` in Etherpad's root directory.

Also see the [plugin list](https://etherpad.org/plugins).

You can also browse to `http://yourEtherpadInstan.ce/admin/plugins`, which will
list all installed plugins and those in the plugin catalog. It even provides
functionality to search through all available plugins.

### Getting your plugin listed

The catalog that the admin UI shows comes from
`https://static.etherpad.org/plugins.json` (the `updateServer` setting). It
lists only the plugins named in the
[ether/plugin-list](https://github.com/ether/plugin-list) repository, so
publishing a package to npm does not add it to the catalog by itself.

To get a plugin listed, publish it to npm first. Then open a pull request on
ether/plugin-list that adds it to `dependencies` in `package.json` with an
exact published version, such as `"ep_example": "1.2.3"`. A malware check
runs on the pull request. Once it is merged, the plugin is tested against the
latest Etherpad release and appears in the catalog. Later releases are picked
up automatically. Being listed does not make a plugin official; see below.

The catalog does not offer every package it knows about. A plugin is left out
when npm marks the published version as deprecated, when the plugin registry
could not get it working against the current Etherpad release, or when it is
on Etherpad's short list of superseded packages that break a working install
(`src/static/js/pluginfw/pluginCatalogFilter.ts`). An already-installed plugin
in that state is flagged as deprecated in the *Installed plugins* list rather
than hidden. The admin UI also refuses to install such a plugin, so a stale
page cannot get one in through the back door. Nothing is hidden or refused on
a failed lookup — if the npm registry cannot be reached the full catalog is
listed and installs proceed — and `pnpm run plugins i ep_<name>` on the server
installs it anyway, for an operator who knows what they are doing.

### Official and third-party plugins

Anyone can publish an `ep_*` package to npm, and the Etherpad project cannot
review all of them. The catalog marks a plugin **Official** when npm
provenance shows that the published version was built by GitHub Actions from
a repository in the [ether](https://github.com/ether) GitHub org. Everything
else is labelled **Third-party**: it is not maintained by the Etherpad
project and it runs code on your server. The admin UI asks for confirmation
before installing a third-party plugin; official plugins install with one
click. Updates of an installed plugin follow the same rule, and an install
always fetches the exact version the catalog showed, so a label shown for one
release never covers a different one.

The check is done when the catalog is refreshed and cached per published
version, so it adds no latency to browsing. It relies on npm provenance
rather than on the package's `repository` field, its maintainer list or the
feed's own flags, because a publisher can set any of those to whatever they
like (`src/static/js/pluginfw/pluginTrust.ts`). A plugin from the ether org
that has not been released with provenance yet shows as third-party until its
next release.

Placeholder packages — a `0.0.0-*` version, or no `repository` in
package.json — are left out of the list, but a search for the exact package
name still finds them, so you can find a package you have just published.

The `pluginCatalogThirdParty` setting in `settings.json` changes this:

| Value | Effect |
| --- | --- |
| `label` (default) | List third-party plugins with a badge; placeholders only on an exact-name search. |
| `hide` | List official plugins only. Needs registry.npmjs.org: if it cannot be reached, nothing can be verified and the list is empty. |
| `all` | List everything, placeholders included. |

None of this affects `pnpm run plugins i ep_<name>` on the server.

## Folder structure

Ideally a plugin has the following folder structure:

```
ep_<plugin>/
 ├ .github/
 │  └ workflows/
 │     └ npmpublish.yml  ◄─ GitHub workflow to auto-publish on push
 ├ static/
 │  ├ css/               ◄─ static .css files
 │  ├ images/            ◄─ static image files
 │  ├ js/
 │  │  └ index.js        ◄─ static client-side code
 │  └ tests/
 │     ├ backend/
 │     │  └ specs/       ◄─ backend (server) tests
 │     └ frontend/
 │        └ specs/       ◄─ frontend (client) tests
 ├ templates/            ◄─ EJS templates (.html, .js, .css, etc.)
 ├ locales/
 │  ├ en.json            ◄─ English (US) strings
 │  └ qqq.json           ◄─ optional hints for translators
 ├ .github/workflows/   ◄─ CI workflows (backend / frontend tests, npm publish)
 ├ LICENSE
 ├ README.md
 ├ ep.json               ◄─ Etherpad plugin definition
 ├ index.js              ◄─ server-side code
 ├ package.json
 └ package-lock.json
```

If your plugin includes client-side hooks, put them in `static/js/`. If you're
adding in CSS or image files, you should put those files in `static/css/ `and
`static/image/`, respectively, and templates go into `templates/`. Translations
go into `locales/`. Tests go in `static/tests/backend/specs/` and
`static/tests/frontend/specs/`.

A Standard directory structure like this makes it easier to navigate through
your code. That said, do note, that this is not actually *required* to make your
plugin run. If you want to make use of our i18n system, you need to put your
translations into `locales/`, though, in order to have them integrated. (See
"Localization" for more info on how to localize your plugin.)

## Plugin definition

Your plugin definition goes into `ep.json`. In this file you register your hook
functions, indicate the parts of your plugin and the order of execution. (A
documentation of all available events to hook into can be found in chapter
[hooks](#all_hooks).)

```json
{
  "parts": [
    {
      "name": "nameThisPartHoweverYouWant",
      "hooks": {
        "authenticate": "ep_<plugin>/<file>:functionName1",
        "expressCreateServer": "ep_<plugin>/<file>:functionName2"
      },
      "client_hooks": {
        "acePopulateDOMLine": "ep_<plugin>/<file>:functionName3"
      }
    }
  ]
}
```

A hook function registration maps a hook name to a hook function specification.
The hook function specification looks like `ep_example/file.js:functionName`. It
consists of two parts separated by a colon: a module name to `require()` and the
name of a function exported by the named module. See
[`module.exports`](https://nodejs.org/docs/latest/api/modules.html#modules_module_exports)
for how to export a function.

For the module name you can omit the `.js` suffix, and if the file is `index.js`
you can use just the directory name. You can also omit the module name entirely,
in which case it defaults to the plugin name (e.g., `ep_example`).

You can also omit the function name. If you do, Etherpad will look for an
exported function whose name matches the name of the hook (e.g.,
`authenticate`).

If either the module name or the function name is omitted (or both), the colon
may also be omitted unless the provided module name contains a colon. (So if the
module name is `C:\foo.js` then the hook function specification with the
function name omitted would be `"C:\\foo.js:"`.)

Examples: Suppose the plugin name is `ep_example`. All of the following are
equivalent, and will cause the `authorize` hook to call the `exports.authorize`
function in `index.js` from the `ep_example` plugin:

* `"authorize": "ep_example/index.js:authorize"`
* `"authorize": "ep_example/index.js:"`
* `"authorize": "ep_example/index.js"`
* `"authorize": "ep_example/index:authorize"`
* `"authorize": "ep_example/index:"`
* `"authorize": "ep_example/index"`
* `"authorize": "ep_example:authorize"`
* `"authorize": "ep_example:"`
* `"authorize": "ep_example"`
* `"authorize": ":authorize"`
* `"authorize": ":"`
* `"authorize": ""`

### Client hooks and server hooks

There are server hooks, which will be executed on the server (e.g.
`expressCreateServer`), and there are client hooks, which are executed on the
client (e.g. `acePopulateDomLine`). Be sure to not make assumptions about the
environment your code is running in, e.g. don't try to access `process`, if you
know your code will be run on the client, and likewise, don't try to access
`window` on the server...

### Styling

When you install a client-side plugin (e.g. one that implements at least one
client-side hook), the plugin name is added to the `class` attribute of the div
`#editorcontainerbox` in the main window. This gives you the opportunity of
tuning the appearance of the main UI in your plugin.

For example, this is the markup with no plugins installed:

```html
<div id="editorcontainerbox" class="">
```

and this is the contents after installing `someplugin`:

```html
<div id="editorcontainerbox" class="ep_someplugin">
```

This feature was introduced in Etherpad **1.8**.

### Parts

As your plugins become more and more complex, you will find yourself in the need
to manage dependencies between plugins. E.g. you want the hooks of a certain
plugin to be executed before (or after) yours. You can also manage these
dependencies in your plugin definition file `ep.json`:

```json
{
  "parts": [
    {
      "name": "onepart",
      "pre": [],
      "post": ["ep_onemoreplugin/partone"]
      "hooks": {
        "storeBar": "ep_monospace/plugin:storeBar",
        "getFoo": "ep_monospace/plugin:getFoo",
      }
    },
    {
      "name": "otherpart",
      "pre": ["ep_my_example/somepart", "ep_otherplugin/main"],
      "post": [],
      "hooks": {
        "someEvent": "ep_my_example/otherpart:someEvent",
        "another": "ep_my_example/otherpart:another"
      }
    }
  ]
}
```

Usually a plugin will add only one functionality at a time, so it will probably
only use one `part` definition to register its hooks. However, sometimes you
have to put different (unrelated) functionalities into one plugin. For this you
will want use parts, so other plugins can depend on them.

#### pre/post

The `"pre"` and `"post"` definitions, affect the order in which parts of a
plugin are executed. This ensures that plugins and their hooks are executed in
the correct order.

`"pre"` lists parts that must be executed *before* the defining part. `"post"`
lists parts that must be executed *after* the defining part.

You can, on a basic level, think of this as double-ended dependency listing. If
you have a dependency on another plugin, you can make sure it loads before yours
by putting it in `"pre"`. If you are setting up things that might need to be
used by a plugin later, you can ensure proper order by putting it in `"post"`.

Note that it would be far more sane to use `"pre"` in almost any case, but if
you want to change config variables for another plugin, or maybe modify its
environment, `"post"` could definitely be useful.

Also, note that dependencies should *also* be listed in your package.json, so
they can be `npm install`'d automagically when your plugin gets installed.

## Package definition

Your plugin must also contain a [package definition
file](https://docs.npmjs.com/files/package.json), called package.json, in the
project root - this file contains various metadata relevant to your plugin, such
as the name and version number, author, project hompage, contributors, a short
description, etc. If you publish your plugin on npm, these metadata are used for
package search etc., but it's necessary for Etherpad plugins, even if you don't
publish your plugin.

```json
{
  "name": "ep_PLUGINNAME",
  "version": "0.0.1",
  "description": "DESCRIPTION",
  "author": "USERNAME (REAL NAME) <MAIL@EXAMPLE.COM>",
  "contributors": [],
  "dependencies": {"MODULE": "0.3.20"},
  "engines": {"node": ">=22.0.0"}
}
```

## Templates

If your plugin adds or modifies the front end HTML (e.g. adding buttons or
changing their functions), you should put the necessary HTML code for such
operations in `templates/`, in files of type ".ejs", since Etherpad uses EJS for
HTML templating. See the following link for more information about EJS:
<https://github.com/visionmedia/ejs>.

## Reading your plugin's settings

Administrators configure a plugin with a top-level block named after it in
`settings.json`, or from `/admin/settings`:

```json
"ep_example": {
  "checkFrequency": 60000,
  "server": {"host": "127.0.0.1"}
}
```

On the server, read the block from the settings module, and give every value
a default so the plugin also works when the block is missing:

```javascript
const settings = require('ep_etherpad-lite/node/utils/Settings');

const pluginSettings = () => settings.ep_example || {};
const checkFrequency = () => pluginSettings().checkFrequency || 60000;
```

Read the settings when you need them, as above, rather than once when the
module loads: an administrator can change `settings.json` and restart
Etherpad from the admin page without the module being loaded again.
Environment variables of the form `EP__ep_example__checkFrequency=30000`
override the same values (see the comments at the top of
`settings.json.template`).

To pass a value to the browser, return it from the server-side
[`clientVars`](./api/hooks_server-side.md#clientvars) hook. It is then
available as `clientVars.<name>` in client-side code:

```javascript
// index.js (server), registered as "clientVars" under "hooks" in ep.json
exports.clientVars = async (hookName, context) => ({
  ep_example: {checkFrequency: checkFrequency()},
});

// static/js/index.js (client), registered as "postAceInit" under "client_hooks"
exports.postAceInit = (hookName, context) => {
  console.log(clientVars.ep_example.checkFrequency);
};
```

Only send what the browser needs: everything in `clientVars` can be read by
anyone who can open a pad, so never put API keys or passwords there.

## Adding a popup

Etherpad's own dialogs (settings, import/export, embed and so on) are `div`s
with the class `popup`. Use the same markup so your dialog looks and behaves
like theirs, and add it to the `editorContainerBox` template block with the
`eejsBlock_editorContainerBox` server hook:

```html
<div id="ep_example-popup" class="popup" role="dialog" aria-labelledby="ep_example-title">
  <div class="popup-content">
    <h1 id="ep_example-title" data-l10n-id="ep_example.title"></h1>
    <!-- your content -->
    <button class="btn btn-primary" data-l10n-id="ep_example.save"></button>
    <button class="btn btn-default" data-l10n-id="ep_example.cancel"></button>
  </div>
</div>
```

To open the popup from a toolbar button, add a button for a command, either
with the `eejsBlock_editbarMenuLeft` hook and markup like
`<li data-type="button" data-key="ep_example">…</li>`, or with the
[toolbar controller](./api/toolbar.md). Then tie the command to the popup in
the `postToolbarInit` client hook:

```javascript
exports.postToolbarInit = (hookName, context) => {
  context.toolbar.registerDropdownCommand('ep_example', 'ep_example-popup');
};
```

The editbar then opens and closes the popup like the built-in ones, and closes
it on `Escape`. From other code, `toggleDropDown('ep_example-popup')` on the
same toolbar object opens it, and `toggleDropDown('none')` closes all popups
(see [Editbar](./api/editbar.md)). Use `btn-primary` for the main action of a
dialog, such as saving, and `btn-default` for secondary ones such as cancel.

A few rules keep plugins consistent with each other and with the skins:

* Don't set `font-family`, `font-size` or the text colour; inherit them. For
  bigger text, use headings.
* Prefer flexbox to absolute positioning.
* Don't add your own styles to Etherpad's elements, such as
  `#editorcontainerbox` or the editor `iframe`; prefix your classes and IDs
  with your plugin's name instead.
* Use the [localization](./localization.md) system for every string.

## Showing notifications

Etherpad shows short notifications ("gritters") in a corner of the pad, for
example when a revision is saved. Client-side plugin code can show its own
with `$.gritter.add()`:

```javascript
const id = $.gritter.add({
  title: window.html10n.get('ep_example.saved.title'),
  text: window.html10n.get('ep_example.saved.text'),
  sticky: false, // true keeps it open until the user closes it
  time: 5000,    // milliseconds before it fades out (default 3000)
  position: 'bottom', // 'top' (default) or 'bottom'
  class_name: 'ep_example-notice',
});
```

`text` is required. `title` and `text` can be strings, which are shown as
plain text, or DOM or jQuery elements. The optional callbacks `before_open`,
`after_open`, `before_close` and `after_close` run at those moments;
returning `false` from `before_open` cancels the notification.

`add()` returns a number. To close that notification from code, pass it with
the `gritter-item-` prefix, or close all of them:

```javascript
$.gritter.remove(`gritter-item-${id}`);
$.gritter.removeAll();
```

Users can close a notification with its close button, or all of them with
`Escape` while the editor has focus.

## Plugin-namespaced pad-wide options

Plugins can ride the existing `padoptions` COLLABROOM rail to store
pad-wide settings — broadcast to every connected client, persisted with the
pad, and honored by `enforceSettings` — instead of inventing their own
message type and storage. The model matches how `enablePadWideSettings`
works for native toggles like sticky chat or line numbers.

### Capability detection

```js
let padOptionsPluginPassthrough = false;
try {
  // The require throws on Etherpad versions that predate this capability;
  // plugins should degrade gracefully (typically falling back to a per-user
  // cookie toggle) when the flag is missing.
  padOptionsPluginPassthrough =
      require('ep_etherpad-lite/node/utils/PluginCapabilities')
          .padOptionsPluginPassthrough === true;
} catch (_e) { /* older core */ }
```

The flag means the core has the passthrough patch *available*. Whether it
is actually *enabled* at runtime is a separate per-instance setting — see
below.

### Runtime flag

The passthrough is gated by `settings.enablePluginPadOptions`, default
`true`. Operators who want to lock plugins out of pad-wide state can flip
it in `settings.json`:

```json
{
  "enablePluginPadOptions": false
}
```

When enabled (the default), the server reflects the value to every client via
`clientVars.enablePluginPadOptions` so plugins can detect both *capable*
(static) and *active* (per-pad request) at the same point.

### Key namespace

Plugins must use keys matching `/^ep_[a-z0-9_]+$/`. The recommended pattern
is `ep_<plugin_name>` (e.g. `ep_table_of_contents`); compose multiple
pad-wide settings under one key as a plain object:

```js
pad.changePadOption('ep_my_plugin', {enabled: true, depth: 3});
```

The server passes through any matching key on the existing `padoptions`
message, persists it with the pad, and broadcasts it to every connected
client. `pad.padOptions.ep_my_plugin` reflects the latest value on every
client.

### Validation

Server-side `Pad.normalizePadSettings()` enforces three rules on every
plugin-namespaced key:

- Values must round-trip through `JSON.stringify` (no functions, symbols,
  BigInt, or circular references).
- Each key's serialized payload must fit within **64 KB**.
- The combined size of all `ep_*` values per pad must fit within **256 KB**.

Values that fail any of these rules are dropped with a `console.warn`; the
rest of the settings round-trip cleanly. The caps prevent a misbehaving
plugin from bloating the persisted pad payload or the COLLABROOM
broadcast.

## Writing and running front-end tests for your plugin

Etherpad allows you to easily create front-end tests for plugins.

1. Create a new folder: `%your_plugin%/static/tests/frontend/specs`
2. Put your spec file in there. (Example spec files are visible in
   `%etherpad_root_folder%/frontend/tests/specs`.)
3. Visit http://yourserver.com/frontend/tests and your front-end tests will run.
