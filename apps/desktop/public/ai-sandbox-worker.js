/*
 * Z-Notes AI sandbox worker.
 *
 * Runs model-authored JavaScript inside a dedicated Web Worker with no DOM,
 * no localStorage and no Tauri/Node APIs. Network access and note operations
 * are only available through the host proxy messages handled below.
 */
(function () {
  'use strict';

  var pending = new Map();
  var nextId = 1;
  var stdout = '';
  var logCount = 0;
  var logTruncated = false;
  var MAX_STDOUT = 50000;
  var MAX_LOGS = 200;
  var MAX_VALUE = 50000;

  function truncate(text, limit) {
    var value = String(text == null ? '' : text);
    if (value.length <= limit) return value;
    return value.slice(0, limit) + '\n…（输出已截断）';
  }

  function formatArg(value) {
    if (typeof value === 'string') return value;
    if (value === undefined) return 'undefined';
    if (value instanceof Error) return value.message || String(value);
    try {
      var text = JSON.stringify(value);
      return text === undefined ? String(value) : text;
    } catch (_error) {
      try {
        return String(value);
      } catch (_inner) {
        return '[unserializable]';
      }
    }
  }

  function writeLog(prefix, args) {
    if (logCount >= MAX_LOGS || logTruncated) {
      if (!logTruncated) {
        logTruncated = true;
        if (stdout.length + 16 <= MAX_STDOUT) stdout += '…（输出已截断）';
      }
      return;
    }
    logCount += 1;
    var line = prefix + Array.prototype.map.call(args, formatArg).join(' ');
    if (stdout.length + line.length + 1 > MAX_STDOUT) {
      logTruncated = true;
      stdout += '…（输出已截断）';
      return;
    }
    stdout += line + '\n';
  }

  var consoleProxy = {
    log: function () {
      writeLog('', arguments);
    },
    info: function () {
      writeLog('', arguments);
    },
    warn: function () {
      writeLog('[warn] ', arguments);
    },
    error: function () {
      writeLog('[error] ', arguments);
    },
    debug: function () {
      writeLog('[debug] ', arguments);
    },
  };

  function hostCall(api, method, args) {
    return new Promise(function (resolve, reject) {
      var id = nextId++;
      pending.set(id, { resolve: resolve, reject: reject });
      self.postMessage({ type: 'proxy', id: id, api: api, method: method, args: args });
    });
  }

  function targetArgs(target) {
    if (typeof target === 'number' && isFinite(target)) return { note_id: target };
    return { uid: String(target == null ? '' : target) };
  }

  var notesProxy = {
    search: function (query, opts) {
      var args = { query: String(query == null ? '' : query) };
      if (opts && typeof opts === 'object') {
        if (opts.limit != null) args.limit = opts.limit;
      }
      return hostCall('notes', 'search_notes', args);
    },
    read: function (target, opts) {
      var args = targetArgs(target);
      if (opts && typeof opts === 'object') {
        if (opts.offset != null) args.offset = opts.offset;
        if (opts.limit != null) args.limit = opts.limit;
      }
      return hostCall('notes', 'read_note', args);
    },
    replace: function (target, oldText, newText, opts) {
      var args = Object.assign(targetArgs(target), {
        old_text: String(oldText == null ? '' : oldText),
        new_text: String(newText == null ? '' : newText),
      });
      if (opts && typeof opts === 'object') {
        if (opts.occurrence != null) args.occurrence = opts.occurrence;
        if (opts.all != null) args.all = opts.all;
        if (opts.heading != null) args.heading = opts.heading;
        if (opts.paragraph != null) args.paragraph = opts.paragraph;
      }
      return hostCall('notes', 'replace_in_note', args);
    },
    update: function (target, content, opts) {
      var args = targetArgs(target);
      if (content && typeof content === 'object' && !Array.isArray(content)) {
        Object.assign(args, content);
      } else {
        args.content = String(content == null ? '' : content);
        if (opts && typeof opts === 'object') Object.assign(args, opts);
      }
      return hostCall('notes', 'update_note', args);
    },
    create: function (options, content, folderId) {
      var args;
      if (options && typeof options === 'object' && !Array.isArray(options)) {
        args = Object.assign({}, options);
      } else {
        args = { title: String(options == null ? '' : options) };
        if (content != null) args.content = String(content);
        if (folderId != null) args.folder_id = folderId;
      }
      return hostCall('notes', 'create_note', args);
    },
    listFolders: function () {
      return hostCall('notes', 'list_folders', {});
    },
    listNotes: function (opts) {
      return hostCall('notes', 'list_notes', opts && typeof opts === 'object' ? opts : {});
    },
  };

  function fetchProxy(url, options) {
    var opts = options && typeof options === 'object' ? options : {};
    var headers = {};
    if (opts.headers && typeof opts.headers === 'object') {
      Object.keys(opts.headers).forEach(function (key) {
        headers[key] = String(opts.headers[key]);
      });
    }
    return hostCall('fetch', 'fetch', {
      url: String(url == null ? '' : url),
      method: String(opts.method || 'GET').toUpperCase(),
      headers: headers,
      body: opts.body == null ? null : String(opts.body),
    }).then(function (result) {
      var body = result && typeof result.body === 'string' ? result.body : '';
      var status = Number(result && result.status) || 0;
      return {
        status: status,
        ok: status >= 200 && status < 300,
        headers: (result && result.headers) || {},
        truncated: !!(result && result.truncated),
        text: function () {
          return Promise.resolve(body);
        },
        json: function () {
          return Promise.resolve().then(function () {
            return JSON.parse(body);
          });
        },
      };
    });
  }

  // Lock down worker globals: no raw network, sockets, imports or caches.
  try {
    self.fetch = fetchProxy;
    self.XMLHttpRequest = undefined;
    self.WebSocket = undefined;
    self.EventSource = undefined;
    self.importScripts = undefined;
    self.indexedDB = undefined;
    self.caches = undefined;
    self.notes = notesProxy;
    self.console = consoleProxy;
  } catch (_error) {
    // Some globals may be read-only in a given engine; the AsyncFunction
    // parameters below still shadow fetch/notes/console for user code.
  }

  var AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

  self.onmessage = function (event) {
    var message = event && event.data;
    if (!message || typeof message !== 'object') return;
    if (message.type === 'proxy-result') {
      var entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.ok) entry.resolve(message.value);
      else entry.reject(new Error(message.error || '沙箱调用失败'));
      return;
    }
    if (message.type !== 'run') return;
    stdout = '';
    logCount = 0;
    logTruncated = false;
    var code = typeof message.code === 'string' ? message.code : '';
    Promise.resolve()
      .then(function () {
        var fn = new AsyncFunction('fetch', 'notes', 'console', '"use strict";\n' + code);
        return fn(fetchProxy, notesProxy, consoleProxy);
      })
      .then(function (value) {
        self.postMessage({
          type: 'done',
          ok: true,
          stdout: truncate(stdout, MAX_STDOUT),
          value: truncate(formatArg(value), MAX_VALUE),
        });
      })
      .catch(function (error) {
        var messageText =
          error && typeof error === 'object' && error.message != null
            ? String(error.message)
            : String(error);
        self.postMessage({
          type: 'done',
          ok: false,
          stdout: truncate(stdout, MAX_STDOUT),
          value: '',
          error: messageText,
        });
      });
  };
})();
