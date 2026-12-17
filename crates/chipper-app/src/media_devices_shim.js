// Run in every frame of every page before its own scripts (renderer.rs, on_context_created).
//
// Chipper never grants camera or microphone. Chromium's Alloy runtime nevertheless lets
// enumerateDevices() return every device with its real label, id and group id. Until a
// grant (which cannot happen), a page gets what Chromium gives before a grant: at most one
// entry per kind, with an empty label, deviceId and groupId.
(function () {
  "use strict";
  var desc = Object.getOwnPropertyDescriptor(Navigator.prototype, "mediaDevices");
  if (!desc || typeof desc.get !== "function") return;
  var getter = desc.get;
  var call = Function.prototype.call;
  var patched = false;

  function blank(kind) {
    var Info = window.MediaDeviceInfo;
    var o = Object.create(Info ? Info.prototype : Object.prototype);
    Object.defineProperties(o, {
      deviceId: { value: "", enumerable: true },
      kind: { value: kind, enumerable: true },
      label: { value: "", enumerable: true },
      groupId: { value: "", enumerable: true },
      toJSON: {
        value: function () {
          return { deviceId: "", kind: kind, label: "", groupId: "" };
        },
      },
    });
    return o;
  }

  // The MediaDevices interface is only installed after this script runs (it is limited to
  // secure contexts), so it is patched the first time a page reads navigator.mediaDevices.
  function patch(md) {
    var proto = Object.getPrototypeOf(md);
    var original = proto && proto.enumerateDevices;
    if (typeof original !== "function") return;
    var replacement = {
      enumerateDevices: function enumerateDevices() {
        return call.call(original, this).then(function (list) {
          var seen = {};
          var out = [];
          for (var i = 0; i < list.length; i++) {
            var k = list[i].kind;
            if (!seen[k]) {
              seen[k] = true;
              out.push(blank(k));
            }
          }
          return out;
        });
      },
    }.enumerateDevices;
    Object.defineProperty(proto, "enumerateDevices", {
      value: replacement,
      writable: true,
      configurable: true,
      enumerable: true,
    });
    patched = true;
  }

  var access = {
    get mediaDevices() {
      var md = call.call(getter, this);
      if (md && !patched) patch(md);
      return md;
    },
  };
  var wrapped = Object.getOwnPropertyDescriptor(access, "mediaDevices").get;
  Object.defineProperty(wrapped, "name", { value: "get mediaDevices" });
  Object.defineProperty(Navigator.prototype, "mediaDevices", {
    get: wrapped,
    set: desc.set,
    enumerable: desc.enumerable,
    configurable: true,
  });
})();
