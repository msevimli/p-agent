/**
 * public/js/plugin-sdk.js — frontend SDK for p-agent plugin dashboards.
 *
 * Loaded inside a plugin dashboard document (served from
 * /plugin-assets/<plugin-id>/...), it exposes window.PAgentPluginSDK and
 * bridges every call to the p-agent host page over postMessage:
 *
 *   const sdk = window.PAgentPluginSDK;
 *
 *   sdk.pluginId                              -> 'hello-dashboard' (derived
 *                                               from the document URL; no
 *                                               configuration needed)
 *   await sdk.getManifest()                   -> the plugin.json manifest
 *   await sdk.getSettings()                   -> merged saved settings
 *   await sdk.saveSettings({key: value})      -> validate + persist, returns
 *                                               the merged settings
 *   await sdk.api('/api/...', {method, body}) -> proxied fetch against the
 *                                               p-agent host (optional)
 *   await sdk.triggerAgent('your prompt')     -> queue a prompt in the main
 *                                               chat pane (visible turn)
 *   sdk.notify('Saved!', 'ok')                -> transient host toast
 *   await sdk.openView('files')               -> open a main workspace view
 *   await sdk.on('status', cb)                -> (future) host events
 *
 * Every call returns a Promise; failures reject with an Error whose message
 * is the host-reported reason. The bridge is origin-agnostic on purpose
 * (the host validates the sender).
 */
(function () {
  if (window.PAgentPluginSDK) return;

  var pluginId =
    (window.location.pathname.match(/^\/plugin-assets\/([^/]+)\//) || [])[1] ||
    window.PAGENT_PLUGIN_ID ||
    '';
  var pending = {};
  var seq = 0;

  function call(type, payload) {
    return new Promise(function (resolve, reject) {
      var id = 'p' + ++seq;
      pending[id] = { resolve: resolve, reject: reject };
      try {
        window.parent.postMessage(
          { __pagent: true, pluginId: pluginId, type: type, id: id, payload: payload === undefined ? null : payload },
          '*'
        );
      } catch (e) {
        delete pending[id];
        reject(e);
      }
      // Safety net: a host that vanished must not leave promises hanging.
      setTimeout(function () {
        if (!pending[id]) return;
        delete pending[id];
        reject(new Error('p-agent host did not answer ' + type + ' (bridged?)'));
      }, 15000);
    });
  }

  window.addEventListener('message', function (ev) {
    var d = ev && ev.data;
    if (!d || !d.__pagent || !d.id || !pending[d.id]) return;
    var p = pending[d.id];
    delete pending[d.id];
    if (d.error) p.reject(new Error(d.error));
    else p.resolve(d.result);
  });

  window.PAgentPluginSDK = {
    pluginId: pluginId,
    getManifest: function () { return call('getManifest'); },
    getSettings: function () { return call('getSettings'); },
    saveSettings: function (settings) { return call('saveSettings', settings); },
    api: function (path, opts) { return call('api', { path: path, opts: opts || {} }); },
    triggerAgent: function (text, opts) { return call('triggerAgent', { text: text, opts: opts || {} }); },
    notify: function (message, kind) { return call('notify', { message: message, kind: kind || 'ok' }); },
    openView: function (name) { return call('openView', { name: name }); },
  };
})();