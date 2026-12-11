// Renderer bootstrap: studio panels + node graph overlay + keyboard shortcuts.
import { bootStudio, selectTool, app } from './panels.js';
import { initNodeGraph } from './nodegraph.js';

(window as unknown as { initNodeGraph: () => void }).initNodeGraph = initNodeGraph;

window.addEventListener('DOMContentLoaded', () => {
  void bootStudio().then(() => {
    window.addEventListener('keydown', e => {
      const mod = e.ctrlKey || e.metaKey;
      const target = e.target as HTMLElement;
      if (target?.matches('input,textarea,select') && !mod) return;
      if (mod && !e.shiftKey && e.key.toLowerCase() === 'z') { app.doc.undo(); e.preventDefault(); }
      else if (mod && (e.key.toLowerCase() === 'y' || (e.shiftKey && e.key.toLowerCase() === 'z'))) { app.doc.redo(); e.preventDefault(); }
      else if (mod && e.key.toLowerCase() === 'd') { app.view.deselect(); e.preventDefault(); }
      else if (mod && e.key.toLowerCase() === 'a') { app.view.selectAll(); e.preventDefault(); }
      else if (mod && e.key.toLowerCase() === 'g') { document.getElementById('nodegraph')!.classList.toggle('open'); e.preventDefault(); }
      else if (mod && e.key.toLowerCase() === 'i') { app.view.invertSelection(); e.preventDefault(); }
      else if (e.key === 'Delete' || e.key === 'Backspace') { app.view.deleteSelectionContent(); e.preventDefault(); }
      else if (e.key === '[') { app.opts.size = Math.max(1, app.opts.size - Math.max(1, app.opts.size * 0.2)); }
      else if (e.key === ']') { app.opts.size = Math.min(400, app.opts.size + Math.max(1, app.opts.size * 0.2)); }
      else if (e.key.toLowerCase() === 'b') selectTool('brush');
      else if (e.key.toLowerCase() === 'e') selectTool('eraser');
      else if (e.key.toLowerCase() === 'g' && !mod) selectTool('bucket');
      else if (e.key.toLowerCase() === 'v') selectTool('move');
      else if (e.key.toLowerCase() === 't') selectTool('text');
      else if (e.key.toLowerCase() === 'i' && !mod) selectTool('eyedropper');
    });
    document.getElementById('canvas-host')?.addEventListener('contextmenu', e => e.preventDefault());
  });
});
