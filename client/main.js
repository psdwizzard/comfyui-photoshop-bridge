/* ComfyUI Bridge v2.1 - workflow & node support
 *
 * Wine/Linux notes:
 * - Floating panels stay on top due to Wine window management.
 *   Dock the panel inside Photoshop to avoid this.
 * - Compact/collapsed mode can cause gray panels under Wine.
 *   MinSize in manifest.xml prevents this; resize recovery is a fallback.
 */

var cs = new CSInterface();
var ws = null;
var connected = false;
var clientId = generateId();
var currentWorkflow = null;  // the loaded workflow (API format)
var nodeInfo = {};           // node id -> {class_type, title, inputs, outputs}
var inputNodeMap = {};       // node id -> which PS source to use
var outputNodeIds = [];      // node ids that produce images
var allWorkflowFiles = [];   // cached workflow file list for filtering
var promptNodeMap = {};      // node id -> text value for prompt/text nodes
var pendingInit = 0;         // counts down as workflows + object_info load
var savedLastWorkflow = '';  // persisted last workflow selection

function generateId() {
    return 'ps_' + Math.random().toString(36).substr(2, 9);
}

function log(msg) {
    var el = document.getElementById('log');
    var ts = new Date().toLocaleTimeString();
    el.textContent = '[' + ts + '] ' + msg + '\n' + el.textContent;
    if (el.textContent.length > 5000) {
        el.textContent = el.textContent.substring(0, 5000);
    }
}

function setStatus(text, cls) {
    var el = document.getElementById('status');
    el.textContent = text;
    el.className = 'status ' + cls;
}

function setProgress(pct) {
    document.getElementById('progressFill').style.width = pct + '%';
}

function getServer() {
    return document.getElementById('server').value.trim();
}

function apiUrl(path) {
    return 'http://' + getServer() + path;
}

function recoverCompactViewport() {
    if (window.innerWidth < 300 || window.innerHeight < 400) {
        log('Panel too small, attempting resize recovery');
        try {
            cs.resizeContent(320, 500);
        } catch (e) {
            log('Resize recovery failed: ' + e.message);
        }
    }
}

// ---- WebSocket Connection ----

function toggleConnection() {
    if (connected) {
        disconnect();
    } else {
        connect();
    }
}

function connect() {
    var server = getServer();
    if (!server) { log('No server address'); return; }

    var url = 'ws://' + server + '/ws?clientId=' + clientId;
    log('Connecting to ' + url);
    setStatus('Connecting...', 'working');

    try {
        ws = new WebSocket(url);
    } catch (e) {
        log('WebSocket error: ' + e.message);
        setStatus('Connection failed', 'disconnected');
        return;
    }

    ws.onopen = function () {
        connected = true;
        setStatus('Connected to ' + server, 'connected');
        document.getElementById('btnConnect').textContent = 'Disconnect';
        log('Connected');
        pendingInit = 2;
        refreshWorkflows();
        fetchObjectInfo();
    };

    ws.onmessage = function (evt) {
        if (typeof evt.data === 'string') {
            try {
                var data = JSON.parse(evt.data);
                handleComfyMessage(data);
            } catch (e) {
                log('Parse error: ' + e.message);
            }
        }
    };

    ws.onerror = function () {
        log('WebSocket error');
        setStatus('Error', 'disconnected');
    };

    ws.onclose = function () {
        connected = false;
        setStatus('Disconnected', 'disconnected');
        document.getElementById('btnConnect').textContent = 'Connect';
        log('Disconnected');
        ws = null;
    };
}

function disconnect() {
    if (ws) ws.close();
}

// ---- Object Info (node types) ----

var objectInfo = {};

function fetchObjectInfo() {
    fetch(apiUrl('/object_info'))
        .then(function (r) { return r.json(); })
        .then(function (data) {
            objectInfo = data;
            log('Loaded ' + Object.keys(data).length + ' node types');
            onInitReady();
        })
        .catch(function (e) {
            log('object_info error: ' + e.message);
            onInitReady();
        });
}

function onInitReady() {
    pendingInit--;
    if (pendingInit > 0) return;
    // Both workflows and object_info are loaded
    if (savedLastWorkflow) {
        var sel = document.getElementById('workflowList');
        sel.value = savedLastWorkflow;
        if (sel.value === savedLastWorkflow) {
            log('Auto-loading last workflow: ' + savedLastWorkflow);
            loadWorkflow(savedLastWorkflow);
        }
    }
}

// Returns widget input specs for a node type (non-connection inputs)
function getWidgetInputSpecs(classType) {
    var info = objectInfo[classType];
    if (!info || !info.input) return [];
    var specs = [];
    var sections = ['required', 'optional'];
    for (var s = 0; s < sections.length; s++) {
        var group = info.input[sections[s]];
        if (!group) continue;
        var groupKeys = Object.keys(group);
        for (var k = 0; k < groupKeys.length; k++) {
            var key = groupKeys[k];
            var spec = group[key];
            var typeName = Array.isArray(spec) ? spec[0] : spec;
            var meta = Array.isArray(spec) ? (spec[1] || {}) : {};
            // Connection types are uppercase words like CLIP, IMAGE, MODEL, etc.
            // Widget types are STRING, INT, FLOAT, BOOLEAN, or arrays (COMBO)
            if (Array.isArray(typeName) || typeName === 'STRING' || typeName === 'INT' ||
                typeName === 'FLOAT' || typeName === 'BOOLEAN') {
                specs.push({
                    key: key,
                    typeName: typeName,
                    controlAfterGenerate: !!meta.control_after_generate
                });
            }
        }
    }
    return specs;
}

// Convert UI-format workflow (nodes+links) to API-format (prompt dict)
function convertUIToAPI(uiWorkflow) {
    if (!uiWorkflow.nodes || !uiWorkflow.links) return null;
    if (Object.keys(objectInfo).length === 0) {
        log('Cannot convert: object_info not loaded yet');
        return null;
    }

    var prompt = {};
    var linkMap = {}; // link_id -> {from_node, from_slot}

    // Build link map: links are [link_id, from_node, from_slot, to_node, to_slot, type]
    for (var i = 0; i < uiWorkflow.links.length; i++) {
        var link = uiWorkflow.links[i];
        linkMap[link[0]] = { fromNode: String(link[1]), fromSlot: link[2] };
    }

    for (var n = 0; n < uiWorkflow.nodes.length; n++) {
        var node = uiWorkflow.nodes[n];
        if (!node.type || node.type === 'Reroute' || node.type === 'Note' ||
            node.type === 'MarkdownNote' || node.type === 'PrimitiveNode') continue;
        // Skip muted nodes
        if (node.mode === 2 || node.mode === 4) continue;
        // Skip nodes not in object_info (UI-only helpers, missing custom nodes)
        if (!objectInfo[node.type]) {
            log('Skipping unknown node: ' + node.type + ' (#' + node.id + ')');
            continue;
        }

        var id = String(node.id);
        var inputs = {};
        var widgetSpecs = getWidgetInputSpecs(node.type);
        var widgetValues = node.widgets_values || [];

        // Map widget values to input keys
        var wIdx = 0;
        for (var w = 0; w < widgetSpecs.length; w++) {
            if (wIdx < widgetValues.length) {
                inputs[widgetSpecs[w].key] = widgetValues[wIdx];
                if (widgetSpecs[w].controlAfterGenerate && wIdx + 1 < widgetValues.length) {
                    var controlValue = widgetValues[wIdx + 1];
                    if (typeof controlValue === 'string' &&
                        /^(fixed|increment|decrement|randomize)$/i.test(controlValue)) {
                        wIdx++;
                    }
                }
                wIdx++;
            }
        }

        // Map linked inputs (connections from other nodes)
        if (node.inputs) {
            for (var inp = 0; inp < node.inputs.length; inp++) {
                var nodeInput = node.inputs[inp];
                if (nodeInput.link != null && linkMap[nodeInput.link]) {
                    var src = linkMap[nodeInput.link];
                    inputs[nodeInput.name] = [src.fromNode, src.fromSlot];
                }
            }
        }

        prompt[id] = {
            class_type: node.type,
            inputs: inputs
        };
        if (node.title) {
            prompt[id]._meta = { title: node.title };
        }
    }

    log('Converted UI workflow: ' + Object.keys(prompt).length + ' nodes');
    return prompt;
}

// ---- Workflows ----

function refreshWorkflows() {
    if (!connected) return;

    fetch(apiUrl('/api/get-workflows'))
        .then(function (r) { return r.json(); })
        .then(function (data) {
            storeAndDisplayWorkflows(data);
        })
        .catch(function () {
            fetch(apiUrl('/userdata?dir=workflows&recurse=true'))
                .then(function (r) { return r.json(); })
                .then(function (files) {
                    storeAndDisplayWorkflows(files);
                })
                .catch(function () {
                    allWorkflowFiles = [];
                    filterWorkflowList();
                    log('Could not list workflows, will use current');
                    onInitReady();
                });
        });
}

function storeAndDisplayWorkflows(files) {
    allWorkflowFiles = [];
    if (Array.isArray(files)) {
        for (var i = 0; i < files.length; i++) {
            var name = typeof files[i] === 'string' ? files[i] : (files[i].name || files[i].path || '');
            if (name && name.match(/\.json$/i)) {
                allWorkflowFiles.push(name);
            }
        }
    }
    log('Found ' + allWorkflowFiles.length + ' saved workflows');
    filterWorkflowList();
    onInitReady();
}

function filterWorkflowList() {
    var sel = document.getElementById('workflowList');
    var filterEl = document.getElementById('workflowFilter');
    var filter = (filterEl ? filterEl.value : '').toLowerCase().trim();

    sel.innerHTML = '<option value="__current__">-- Use Current Workflow --</option>';

    var count = 0;
    for (var i = 0; i < allWorkflowFiles.length; i++) {
        var name = allWorkflowFiles[i];
        var display = name.replace(/\.json$/i, '').replace(/^workflows\//, '');
        if (filter && display.toLowerCase().indexOf(filter) === -1) continue;
        var opt = document.createElement('option');
        opt.value = name;
        opt.textContent = display;
        sel.appendChild(opt);
        count++;
    }

    if (filter) {
        document.getElementById('workflowInfo').textContent = 'Showing ' + count + ' of ' + allWorkflowFiles.length + ' workflows';
    }
}

function onWorkflowSelected() {
    var sel = document.getElementById('workflowList');
    var val = sel.value;
    saveSettings();
    if (!val || val === '__current__') return;
    loadWorkflow(val);
}

function loadWorkflow(val) {
    if (!connected) { log('Not connected'); return; }

    if (!val) {
        var sel = document.getElementById('workflowList');
        val = sel.value;
    }

    if (val === '__current__') {
        log('Loading current workflow from ComfyUI...');
        fetch(apiUrl('/prompt'))
            .then(function (r) { return r.json(); })
            .then(function (data) {
                if (data.exec_info) {
                    log('No workflow currently queued, trying history...');
                    return fetch(apiUrl('/history?max_items=1'))
                        .then(function (r) { return r.json(); })
                        .then(function (hist) {
                            var keys = Object.keys(hist);
                            if (keys.length > 0 && hist[keys[0]].prompt) {
                                var prompt = hist[keys[0]].prompt;
                                if (prompt[2]) {
                                    parseWorkflow(prompt[2]);
                                }
                            } else {
                                log('No workflow found in history');
                            }
                        });
                }
            })
            .catch(function (e) { log('Load error: ' + e.message); });
        return;
    }

    log('Loading workflow: ' + val);
    fetch(apiUrl('/userdata/' + encodeURIComponent('workflows/' + val)))
        .then(function (r) {
            if (!r.ok) {
                throw new Error('Server returned ' + r.status + ' for workflow');
            }
            return r.text();
        })
        .then(function (text) {
            if (!text || !text.trim()) {
                throw new Error('Workflow file is empty');
            }
            var data = JSON.parse(text);
            if (data.nodes && data.links) {
                log('UI-format workflow detected (' + data.nodes.length + ' nodes), converting to API format...');
                var apiFormat = convertUIToAPI(data);
                if (apiFormat) {
                    parseWorkflow(apiFormat);
                } else {
                    log('Conversion failed. Load this workflow in ComfyUI browser, then use "Use Current Workflow"');
                    document.getElementById('workflowInfo').textContent = 'Conversion failed - load in ComfyUI browser first';
                }
            } else {
                log('API-format workflow loaded directly');
                parseWorkflow(data);
            }
        })
        .catch(function (e) { log('Load error: ' + e.message); });
}

// ---- Parse Workflow & Detect Nodes ----

function parseWorkflow(apiWorkflow) {
    currentWorkflow = apiWorkflow;
    nodeInfo = {};
    inputNodeMap = {};
    outputNodeIds = [];
    promptNodeMap = {};

    var inputNodes = [];
    var outputNodes = [];
    var exposedNodes = [];  // nodes with # prefix in title
    var nodeIds = Object.keys(apiWorkflow);

    for (var i = 0; i < nodeIds.length; i++) {
        var id = nodeIds[i];
        var node = apiWorkflow[id];
        var ct = node.class_type;
        var title = (node._meta && node._meta.title) || ct;

        nodeInfo[id] = { class_type: ct, title: title };

        if (ct === 'LoadImage' || ct === 'LoadImageMask' ||
            ct === 'Image Load' || ct === 'Load Image' ||
            ct.indexOf('LoadImage') !== -1) {
            inputNodes.push({ id: id, title: title, class_type: ct });
        }

        if (ct === 'SaveImage' || ct === 'PreviewImage' ||
            ct === 'Image Save' || ct === 'Save Image' ||
            ct.indexOf('SaveImage') !== -1 || ct.indexOf('PreviewImage') !== -1) {
            outputNodes.push({ id: id, title: title, class_type: ct });
            outputNodeIds.push(id);
        }

        // Nodes with # prefix in title are exposed to Photoshop panel
        if (title.charAt(0) === '#' && node.inputs) {
            var displayTitle = title.substring(1).trim();
            var fields = [];
            var keys = Object.keys(node.inputs);
            for (var k = 0; k < keys.length; k++) {
                var key = keys[k];
                var val = node.inputs[key];
                // Arrays are connections to other nodes — skip them
                if (Array.isArray(val)) continue;
                fields.push({ key: key, value: val, type: typeof val });
            }
            if (fields.length > 0) {
                exposedNodes.push({ id: id, title: displayTitle, class_type: ct, fields: fields });
                log('Exposed: #' + id + ' "' + displayTitle + '" (' + fields.length + ' fields)');
            } else {
                log('Tagged node #' + id + ' "' + displayTitle + '" has no editable fields');
            }
        }
    }

    log('Workflow: ' + nodeIds.length + ' nodes, ' + inputNodes.length + ' inputs, ' + outputNodes.length + ' outputs, ' + exposedNodes.length + ' exposed');
    document.getElementById('workflowInfo').textContent =
        nodeIds.length + ' nodes | ' + exposedNodes.length + ' controls | ' + inputNodes.length + ' image inputs';

    renderExposedNodes(exposedNodes);
    renderInputNodes(inputNodes);
    renderOutputNodes(outputNodes);
}

function renderInputNodes(nodes) {
    var el = document.getElementById('inputNodes');
    if (nodes.length === 0) {
        el.innerHTML = '<span style="color:#888">No image input nodes found</span>';
        return;
    }

    var html = '';
    for (var i = 0; i < nodes.length; i++) {
        var n = nodes[i];
        inputNodeMap[n.id] = 'document';

        html += '<div class="node-map">';
        html += '<div class="node-map-item">';
        html += '<span class="node-id">#' + n.id + '</span>';
        html += '<span class="node-title">' + escHtml(n.title) + '</span>';
        html += '</div>';
        html += '<div class="node-map-item">';
        html += '<label style="min-width:50px">Source:</label>';
        html += '<select onchange="inputNodeMap[\'' + n.id + '\']=this.value">';
        html += '<option value="document">Document</option>';
        html += '<option value="layer">Active Layer</option>';
        html += '<option value="skip">Skip (use ComfyUI image)</option>';
        html += '</select>';
        html += '</div>';
        html += '</div>';
    }
    el.innerHTML = html;
}

function renderOutputNodes(nodes) {
    var el = document.getElementById('outputNodes');
    if (nodes.length === 0) {
        el.innerHTML = '<span style="color:#888">No image output nodes found</span>';
        return;
    }

    var html = '';
    for (var i = 0; i < nodes.length; i++) {
        var n = nodes[i];
        html += '<div class="node-map-item">';
        html += '<span class="node-id">#' + n.id + '</span>';
        html += '<span class="node-type">' + escHtml(n.class_type) + '</span>';
        html += '<span class="node-title">' + escHtml(n.title) + '</span>';
        html += '</div>';
    }
    el.innerHTML = html;
}

function renderExposedNodes(nodes) {
    var el = document.getElementById('promptNodes');
    if (nodes.length === 0) {
        el.innerHTML = '<span style="color:#888">No #-tagged nodes in this workflow</span>';
        return;
    }

    var html = '';
    for (var i = 0; i < nodes.length; i++) {
        var n = nodes[i];
        html += '<div class="node-map">';
        html += '<div class="node-map-item">';
        html += '<span class="node-title" style="font-weight:bold">' + escHtml(n.title) + '</span>';
        html += '<span class="node-type">' + escHtml(n.class_type) + '</span>';
        html += '</div>';

        for (var f = 0; f < n.fields.length; f++) {
            var field = n.fields[f];
            var dataAttrs = 'data-node-id="' + n.id + '" data-input-key="' + escHtml(field.key) + '"';

            if (field.type === 'string' && field.value.length > 40) {
                // Long text — textarea (prompts, descriptions)
                html += '<label style="color:#888; font-size:10px">' + escHtml(field.key) + '</label>';
                html += '<textarea rows="3" ' + dataAttrs + ' onchange="updateExposedField(this)">';
                html += escHtml(field.value);
                html += '</textarea>';
            } else if (field.type === 'number') {
                // Number — inline row with label
                html += '<div class="node-map-item">';
                html += '<label style="min-width:80px; color:#aaa">' + escHtml(field.key) + '</label>';
                html += '<input type="number" ' + dataAttrs + ' value="' + field.value + '" ';
                html += 'step="' + (Number.isInteger(field.value) ? '1' : '0.01') + '" ';
                html += 'onchange="updateExposedField(this)" style="flex:1" />';
                html += '</div>';
            } else if (field.type === 'boolean') {
                // Boolean — checkbox
                html += '<div class="node-map-item">';
                html += '<label style="min-width:80px; color:#aaa">' + escHtml(field.key) + '</label>';
                html += '<input type="checkbox" ' + dataAttrs + ' ' + (field.value ? 'checked' : '') + ' ';
                html += 'onchange="updateExposedField(this)" />';
                html += '</div>';
            } else {
                // Short string — text input (model names, filenames, etc.)
                html += '<div class="node-map-item">';
                html += '<label style="min-width:80px; color:#aaa">' + escHtml(field.key) + '</label>';
                html += '<input type="text" ' + dataAttrs + ' value="' + escHtml(String(field.value)) + '" ';
                html += 'onchange="updateExposedField(this)" style="flex:1" />';
                html += '</div>';
            }
        }
        html += '</div>';
    }
    el.innerHTML = html;
}

function updateExposedField(el) {
    var nodeId = el.getAttribute('data-node-id');
    var key = el.getAttribute('data-input-key');
    if (!currentWorkflow || !currentWorkflow[nodeId] || !currentWorkflow[nodeId].inputs) return;

    var original = currentWorkflow[nodeId].inputs[key];
    if (el.type === 'checkbox') {
        currentWorkflow[nodeId].inputs[key] = el.checked;
    } else if (el.type === 'number' || typeof original === 'number') {
        currentWorkflow[nodeId].inputs[key] = Number(el.value);
    } else if (el.tagName === 'TEXTAREA') {
        currentWorkflow[nodeId].inputs[key] = el.value;
    } else {
        currentWorkflow[nodeId].inputs[key] = el.value;
    }
}

function escHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function jsonStringLiteral(value) {
    return JSON.stringify(String(value));
}

function buildInlineExportScript(mode, filePath) {
    var filePathLiteral = jsonStringLiteral(filePath);
    return [
        '(function(){',
        'try {',
        'if (!app.documents.length) return "ERR|No document open";',
        'var doc = app.activeDocument;',
        'var outFile = new File(' + filePathLiteral + ');',
        'if (outFile.parent && !outFile.parent.exists) outFile.parent.create();',
        'var opts = new PNGSaveOptions();',
        'opts.compression = 6;',
        'opts.interlaced = false;',
        (mode === 'layer'
            ? [
                'var layer = doc.activeLayer;',
                'if (!layer) return "ERR|No active layer";',
                'var tempDoc = app.documents.add(doc.width, doc.height, doc.resolution, "temp_export", NewDocumentMode.RGB, DocumentFill.TRANSPARENT);',
                'app.activeDocument = doc;',
                'layer.duplicate(tempDoc, ElementPlacement.INSIDE);',
                'app.activeDocument = tempDoc;',
                'try { tempDoc.trim(TrimType.TRANSPARENT, true, true, true, true); } catch (trimError) {}',
                'tempDoc.saveAs(outFile, opts, true, Extension.LOWERCASE);',
                'tempDoc.close(SaveOptions.DONOTSAVECHANGES);',
                'app.activeDocument = doc;'
              ].join('')
            : 'doc.saveAs(outFile, opts, true, Extension.LOWERCASE);'
        ),
        'return "OK|" + outFile.fsName;',
        '} catch (e) {',
        'return "ERR|" + (e && e.message ? e.message : String(e));',
        '}',
        '})()'
    ].join('');
}

function buildInlineImportScript(filePath) {
    var filePathLiteral = jsonStringLiteral(filePath);
    return [
        '(function(){',
        'try {',
        'if (!app.documents.length) return "ERR|No document open";',
        'var doc = app.activeDocument;',
        'var f = new File(' + filePathLiteral + ');',
        'if (!f.exists) return "ERR|File not found: " + f.fsName;',
        'var importDoc = app.open(f);',
        'importDoc.selection.selectAll();',
        'importDoc.selection.copy();',
        'importDoc.close(SaveOptions.DONOTSAVECHANGES);',
        'app.activeDocument = doc;',
        'doc.paste();',
        'doc.activeLayer.name = "ComfyUI Output";',
        'return "OK|" + doc.activeLayer.name;',
        '} catch (e) {',
        'return "ERR|" + (e && e.message ? e.message : String(e));',
        '}',
        '})()'
    ].join('');
}

function parseHostResult(result) {
    if (!result || result === 'EvalScript error.' || result === 'undefined') {
        return { error: 'Empty response from Photoshop host' };
    }

    if (typeof result === 'string' && result.indexOf('ERR|') === 0) {
        return { error: result.substring(4) };
    }

    if (typeof result === 'string' && result.indexOf('OK|') === 0) {
        return { success: true, value: result.substring(3), path: result.substring(3), layer: result.substring(3) };
    }

    try {
        return JSON.parse(result);
    } catch (e) {
        return { raw: result };
    }
}

function getUploadInputKey(nodeId) {
    if (!currentWorkflow || !currentWorkflow[nodeId] || !currentWorkflow[nodeId].inputs) {
        return 'image';
    }

    var inputs = currentWorkflow[nodeId].inputs;
    var keys = Object.keys(inputs);
    var priority = ['image', 'layer_or_group', 'layer', 'filename', 'file', 'path'];

    for (var p = 0; p < priority.length; p++) {
        if (inputs.hasOwnProperty(priority[p]) && !Array.isArray(inputs[priority[p]])) {
            return priority[p];
        }
    }

    for (var i = 0; i < keys.length; i++) {
        var key = keys[i];
        if (Array.isArray(inputs[key])) continue;
        if (/^(image|layer_or_group|layer|filename|file|path)$/i.test(key)) return key;
    }

    for (var j = 0; j < keys.length; j++) {
        var key2 = keys[j];
        if (Array.isArray(inputs[key2])) continue;
        if (/image|layer|file|path/i.test(key2)) return key2;
    }

    return 'image';
}

// ---- Handle ComfyUI Messages ----

function handleComfyMessage(data) {
    if (data.type === 'status') {
        var q = data.data.status.exec_info.queue_remaining;
        if (q === 0) {
            setStatus('Connected - Idle', 'connected');
            setProgress(0);
        }
    } else if (data.type === 'executing') {
        if (data.data.node) {
            var nTitle = (nodeInfo[data.data.node] && nodeInfo[data.data.node].title) || data.data.node;
            setStatus('Running: ' + nTitle, 'working');
        } else {
            setStatus('Connected - Done', 'connected');
            setProgress(100);
            log('Execution complete');
        }
    } else if (data.type === 'progress') {
        var pct = Math.round((data.data.value / data.data.max) * 100);
        setStatus('Progress: ' + pct + '%', 'working');
        setProgress(pct);
    } else if (data.type === 'executed') {
        var nTitle2 = (nodeInfo[data.data.node] && nodeInfo[data.data.node].title) || data.data.node;
        log('Done: ' + nTitle2);
        if (data.data.output && data.data.output.images) {
            var imgs = data.data.output.images;
            for (var i = 0; i < imgs.length; i++) {
                log('Output: ' + imgs[i].filename);
                if (document.getElementById('autoImport').value === 'yes') {
                    importFromComfyUI(imgs[i].filename, imgs[i].subfolder, imgs[i].type);
                }
            }
        }
    } else if (data.type === 'execution_error') {
        log('ERROR: ' + JSON.stringify(data.data).substring(0, 200));
        setStatus('Error', 'disconnected');
        setProgress(0);
    }
}

// ---- Send & Queue ----

function sendAndQueue() {
    if (!connected) { log('Not connected'); return; }
    if (!currentWorkflow) { log('No workflow loaded'); return; }

    var inputIds = Object.keys(inputNodeMap).filter(function (id) {
        return inputNodeMap[id] !== 'skip';
    });

    if (inputIds.length === 0) {
        log('No input nodes mapped, queueing as-is');
        queueWorkflow();
        return;
    }

    // Check if a document is open before trying to export
    cs.evalScript('try { app.activeDocument.name } catch(e) { "NO_DOC" }', function (result) {
        if (result === 'NO_DOC' || result === 'EvalScript error.' || !result) {
            log('No document open in Photoshop. Open or create a document first.');
            setStatus('No document open', 'disconnected');
            return;
        }
        log('Exporting from: ' + result);
        doExportAndQueue(inputIds);
    });
}

function doExportAndQueue(inputIds) {
    setStatus('Exporting images...', 'working');
    var pending = inputIds.length;

    for (var i = 0; i < inputIds.length; i++) {
        (function (nodeId) {
            var mode = inputNodeMap[nodeId];
            var tempName = 'ps_input_' + nodeId + '.png';
            var tempPathWin = 'Z:\\tmp\\' + tempName;
            var tempPathLinux = '/tmp/' + tempName;

            var script = buildInlineExportScript(mode, tempPathWin);

            cs.evalScript(script, function (result) {
                var res = parseHostResult(result);
                if (res.error) {
                    log('Export failed node #' + nodeId + ': ' + res.error);
                    pending--;
                    if (pending <= 0) queueWorkflow();
                    return;
                }
                if (!res.success) {
                    log('Export parse error node #' + nodeId + ': ' + result);
                    pending--;
                    if (pending <= 0) queueWorkflow();
                    return;
                }

                uploadForNode(nodeId, tempPathLinux, tempName, function () {
                    pending--;
                    if (pending <= 0) {
                        queueWorkflow();
                    }
                });
            });
        })(inputIds[i]);
    }
}

function uploadForNode(nodeId, linuxPath, filename, callback) {
    var url = apiUrl('/upload/image');
    setStatus('Uploading for node #' + nodeId + '...', 'working');

    var fs = require('fs');
    try {
        var buffer = fs.readFileSync(linuxPath);
        var blob = new Blob([buffer], { type: 'image/png' });
        var formData = new FormData();
        formData.append('image', blob, filename);
        formData.append('overwrite', 'true');

        fetch(url, { method: 'POST', body: formData })
            .then(function (r) { return r.json(); })
            .then(function (data) {
                log('Uploaded ' + filename + ': ' + (data.name || JSON.stringify(data)));
                if (currentWorkflow[nodeId] && currentWorkflow[nodeId].inputs) {
                    var inputKey = getUploadInputKey(nodeId);
                    currentWorkflow[nodeId].inputs[inputKey] = data.name || filename;
                    log('Mapped upload for node #' + nodeId + ' to input "' + inputKey + '"');
                }
                callback();
            })
            .catch(function (e) {
                log('Upload error: ' + e.message);
                callback();
            });
    } catch (e) {
        log('File read error: ' + e.message);
        callback();
    }
}

function queueWorkflow() {
    if (!currentWorkflow) {
        queuePrompt();
        return;
    }

    setStatus('Queueing workflow...', 'working');
    log('Queueing workflow with ' + Object.keys(currentWorkflow).length + ' nodes');

    fetch(apiUrl('/prompt'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            prompt: currentWorkflow,
            client_id: clientId
        })
    })
    .then(function (r) { return r.json(); })
    .then(function (data) {
        if (data.error) {
            log('Queue error: ' + JSON.stringify(data.error).substring(0, 200));
            setStatus('Queue error', 'disconnected');
        } else if (data.node_errors && Object.keys(data.node_errors).length > 0) {
            log('Node errors: ' + JSON.stringify(data.node_errors).substring(0, 200));
            setStatus('Node errors', 'disconnected');
        } else {
            log('Queued: ' + (data.prompt_id || 'ok'));
            setStatus('Running...', 'working');
        }
    })
    .catch(function (e) {
        log('Queue error: ' + e.message);
        setStatus('Queue failed', 'disconnected');
    });
}

function queuePrompt() {
    if (!connected) { log('Not connected'); return; }

    setStatus('Queueing...', 'working');
    fetch(apiUrl('/prompt'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: clientId })
    })
    .then(function (r) { return r.json(); })
    .then(function (data) {
        if (data.error) {
            log('Queue error: ' + data.error);
        } else {
            log('Queued: ' + (data.prompt_id || 'ok'));
        }
    })
    .catch(function (e) { log('Queue error: ' + e.message); });
}

function cancelQueue() {
    fetch(apiUrl('/interrupt'), { method: 'POST' })
        .then(function () { log('Cancelled'); setStatus('Cancelled', 'connected'); setProgress(0); })
        .catch(function (e) { log('Cancel error: ' + e.message); });
}

// ---- Receive Image from ComfyUI ----

function importFromComfyUI(filename, subfolder, type) {
    var url = apiUrl('/view?filename=' + encodeURIComponent(filename));
    if (subfolder) url += '&subfolder=' + encodeURIComponent(subfolder);
    if (type) url += '&type=' + encodeURIComponent(type);

    setStatus('Downloading result...', 'working');
    log('Fetching: ' + filename);

    var tempPath = '/tmp/comfyui_bridge_recv_' + Date.now() + '.png';

    fetch(url)
        .then(function (r) { return r.arrayBuffer(); })
        .then(function (buffer) {
            var fs = require('fs');
            fs.writeFileSync(tempPath, Buffer.from(buffer));

            var winPath = 'Z:' + tempPath.replace(/\//g, '\\');
            var script = buildInlineImportScript(winPath);
            cs.evalScript(script, function (result) {
                var res = parseHostResult(result);
                if (res.error) {
                    log('Import failed: ' + res.error);
                    try { fs.unlinkSync(tempPath); } catch (x) {}
                    return;
                }
                if (res.layer) {
                    log('Imported layer: ' + res.layer);
                    setStatus('Connected - Imported', 'connected');
                } else {
                    log('Import: ' + result);
                }
                try { fs.unlinkSync(tempPath); } catch (x) {}
            });
        })
        .catch(function (e) { log('Download error: ' + e.message); });
}

// ---- Send only (no queue) ----

function sendToComfyUI() {
    if (!connected) { log('Not connected'); return; }
    var mode = document.getElementById('sendMode').value;
    var tempPath = 'Z:\\tmp\\comfyui_bridge_send.png';

    setStatus('Exporting...', 'working');
    var script = buildInlineExportScript(mode, tempPath);

    cs.evalScript(script, function (result) {
        var res = parseHostResult(result);
        if (res.error) {
            log('Export failed: ' + res.error);
            setStatus('Export failed', 'disconnected');
            return;
        }
        if (!res.success) {
            log('Export error: ' + result);
            return;
        }
        uploadToComfyUI('/tmp/comfyui_bridge_send.png');
    });
}

function uploadToComfyUI(linuxPath) {
    var url = apiUrl('/upload/image');
    setStatus('Uploading...', 'working');

    var fs = require('fs');
    try {
        var buffer = fs.readFileSync(linuxPath);
        var blob = new Blob([buffer], { type: 'image/png' });
        var fd = new FormData();
        fd.append('image', blob, 'photoshop_input.png');
        fd.append('overwrite', 'true');

        fetch(url, { method: 'POST', body: fd })
            .then(function (r) { return r.json(); })
            .then(function (data) {
                log('Uploaded: ' + JSON.stringify(data));
                setStatus('Connected - Image sent', 'connected');
            })
            .catch(function (e) { log('Upload error: ' + e.message); });
    } catch (e) {
        log('File read error: ' + e.message);
    }
}

// ---- Settings Persistence ----

function saveSettings() {
    try {
        var settings = {
            server: document.getElementById('server').value,
            sendMode: document.getElementById('sendMode').value,
            autoImport: document.getElementById('autoImport').value,
            workflowFilter: document.getElementById('workflowFilter').value,
            lastWorkflow: document.getElementById('workflowList').value
        };
        var fs = require('fs');
        var settingsPath = cs.getSystemPath(SystemPath.EXTENSION) + '/settings.json';
        fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
    } catch (e) {
    }
}

function loadSettings() {
    try {
        var fs = require('fs');
        var settingsPath = cs.getSystemPath(SystemPath.EXTENSION) + '/settings.json';
        if (fs.existsSync(settingsPath)) {
            var data = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
            if (data.server) document.getElementById('server').value = data.server;
            if (data.sendMode) document.getElementById('sendMode').value = data.sendMode;
            if (data.autoImport) document.getElementById('autoImport').value = data.autoImport;
            if (data.workflowFilter) document.getElementById('workflowFilter').value = data.workflowFilter;
            if (data.lastWorkflow) savedLastWorkflow = data.lastWorkflow;
            log('Loaded saved settings (server: ' + data.server + ')');
        }
    } catch (e) {
    }
}

document.getElementById('server').addEventListener('change', saveSettings);
document.getElementById('sendMode').addEventListener('change', saveSettings);
document.getElementById('autoImport').addEventListener('change', saveSettings);
document.getElementById('workflowList').addEventListener('change', onWorkflowSelected);

var filterTimer = null;
document.getElementById('workflowFilter').addEventListener('input', function() {
    if (filterTimer) clearTimeout(filterTimer);
    filterTimer = setTimeout(filterWorkflowList, 150);
});

var resizeTimer = null;
window.addEventListener('resize', function() {
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(recoverCompactViewport, 200);
});

loadSettings();
log('ComfyUI Bridge v2.1.1 loaded');
log('Client ID: ' + clientId);
recoverCompactViewport();

// Auto-connect if we have a saved server address
if (getServer()) {
    log('Auto-connecting to saved server...');
    connect();
}
