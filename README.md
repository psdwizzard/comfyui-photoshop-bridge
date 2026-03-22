# ComfyUI Photoshop Bridge

A CEP (Common Extensibility Platform) extension that connects Adobe Photoshop to a ComfyUI server, allowing you to send layers/documents to ComfyUI workflows and import the results back as new layers.

## Features

- **Connect to ComfyUI** — Enter your ComfyUI server address and connect directly from inside Photoshop
- **Browse & filter workflows** — Select saved workflows from ComfyUI with live filtering
- **Smart node mapping** — Automatically detects input/output nodes; tag nodes with `#` in their titles for quick controls
- **Send document or layer** — Send the entire document or just the active layer as input to ComfyUI
- **Auto-import results** — Generated images are automatically imported back into Photoshop as new layers
- **Real-time progress** — See queue progress and execution status live in the panel

## Installation

1. Copy the `com.comfyui.bridge` folder to your Photoshop CEP extensions directory:
   - **Windows:** `C:\Program Files\Adobe\Adobe Photoshop <version>\Required\CEP\extensions\`
   - **macOS:** `/Applications/Adobe Photoshop <version>/Required/CEP/extensions/`
   - **Linux (Wine):** `<prefix>/drive_c/Program Files/Adobe/Adobe Photoshop <version>/Required/CEP/extensions/`

2. Enable unsigned extensions (required for development):
   - On Windows, set the registry key or use the `.debug` file
   - The included `.debug` file enables debug mode on port 8098

3. Restart Photoshop and open the panel via **Window > Extensions > ComfyUI Bridge**

## Requirements

- Adobe Photoshop with CEP support (CS6+ / CC 2015+)
- A running ComfyUI server (default: `127.0.0.1:8188`)
- Saved workflows in ComfyUI (the extension loads from ComfyUI's saved workflows)

## Usage

1. Start your ComfyUI server
2. Open the ComfyUI Bridge panel in Photoshop
3. Enter your ComfyUI server address and click **Connect**
4. Select a saved workflow from the dropdown
5. Configure input/output node mappings
6. Click **Run** to send your image to ComfyUI and get results back

## Workflow Tagging

Tag ComfyUI nodes with `#` in their title (e.g., `#Prompt`, `#Steps`) to expose them as quick controls in the Photoshop panel. This lets you tweak common parameters without leaving Photoshop.

## License

MIT
