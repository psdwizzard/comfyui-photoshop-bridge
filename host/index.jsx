// ExtendScript host functions for Photoshop

// Get active document info
function getDocumentInfo() {
    try {
        var doc = app.activeDocument;
        return JSON.stringify({
            name: doc.name,
            width: doc.width.as("px"),
            height: doc.height.as("px"),
            resolution: doc.resolution,
            layers: getLayerNames(doc)
        });
    } catch (e) {
        return JSON.stringify({ error: e.message });
    }
}

function getLayerNames(doc) {
    var names = [];
    for (var i = 0; i < doc.layers.length; i++) {
        names.push({
            name: doc.layers[i].name,
            id: doc.layers[i].id,
            kind: doc.layers[i].kind.toString(),
            visible: doc.layers[i].visible
        });
    }
    return names;
}

// Export active document or selection as PNG base64
function exportActiveLayerPNG() {
    try {
        var doc = app.activeDocument;
        var tempFile = new File(Folder.temp + "/comfyui_bridge_temp.png");

        var opts = new PNGSaveOptions();
        opts.compression = 6;
        opts.interlaced = false;

        // Save a copy
        doc.saveAs(tempFile, opts, true, Extension.LOWERCASE);

        // Read as binary and encode base64
        tempFile.open("r");
        tempFile.encoding = "BINARY";
        var data = tempFile.read();
        tempFile.close();
        tempFile.remove();

        return data;
    } catch (e) {
        return JSON.stringify({ error: e.message });
    }
}

// Export current document as PNG to a temp path and return the path
function exportToPNG(filePath) {
    try {
        var doc = app.activeDocument;
        var f = new File(filePath);
        var opts = new PNGSaveOptions();
        opts.compression = 6;
        opts.interlaced = false;
        doc.saveAs(f, opts, true, Extension.LOWERCASE);
        return JSON.stringify({ success: true, path: f.fsName });
    } catch (e) {
        return JSON.stringify({ error: e.message });
    }
}

// Import an image file as a new layer
function importImageAsLayer(filePath) {
    try {
        var doc = app.activeDocument;
        var f = new File(filePath);
        if (!f.exists) {
            return JSON.stringify({ error: "File not found: " + filePath });
        }

        // Open the image
        var importDoc = app.open(f);
        importDoc.selection.selectAll();
        importDoc.selection.copy();
        importDoc.close(SaveOptions.DONOTSAVECHANGES);

        // Paste into active document
        app.activeDocument = doc;
        doc.paste();
        doc.activeLayer.name = "ComfyUI Output";

        return JSON.stringify({ success: true, layer: doc.activeLayer.name });
    } catch (e) {
        return JSON.stringify({ error: e.message });
    }
}

// Create a new document
function createNewDocument(width, height, name) {
    try {
        var doc = app.documents.add(
            UnitValue(width, "px"),
            UnitValue(height, "px"),
            72,
            name || "ComfyUI",
            NewDocumentMode.RGB,
            DocumentFill.WHITE
        );
        return JSON.stringify({ success: true, name: doc.name });
    } catch (e) {
        return JSON.stringify({ error: e.message });
    }
}

// Get selected layer image as PNG to temp path
function exportSelectedLayerPNG(filePath) {
    try {
        var doc = app.activeDocument;
        var layer = doc.activeLayer;

        // Duplicate layer to new doc
        var newDoc = app.documents.add(
            doc.width, doc.height, doc.resolution,
            "temp_export", NewDocumentMode.RGB,
            DocumentFill.TRANSPARENT
        );

        app.activeDocument = doc;
        layer.duplicate(newDoc, ElementPlacement.INSIDE);

        app.activeDocument = newDoc;
        newDoc.flatten();

        var f = new File(filePath);
        var opts = new PNGSaveOptions();
        opts.compression = 6;
        newDoc.saveAs(f, opts, true, Extension.LOWERCASE);
        newDoc.close(SaveOptions.DONOTSAVECHANGES);

        app.activeDocument = doc;
        return JSON.stringify({ success: true, path: f.fsName });
    } catch (e) {
        return JSON.stringify({ error: e.message });
    }
}
