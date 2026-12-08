// Mermaid shares its configuration and parser across all diagrams in the document.
let tail = Promise.resolve();

export function enqueueMermaidRender<T>(run: () => Promise<T>): Promise<T> {
  const render = tail.then(run);
  tail = render.then(() => {}, () => {});
  return render;
}
