/** The destructive-confirm copy, declared once so every delete surface reads the same sentence. */
export const DELETE_TRACK_COPY = Object.freeze({
  title: 'Delete this track?',
  description: 'The track, its conversations, and its terminals are removed. This cannot be undone.',
  confirmLabel: 'Delete track',
});

export const DELETE_TERMINAL_COPY = Object.freeze({
  title: 'Delete this terminal?',
  description: 'The terminal and its running process are removed. This cannot be undone.',
  confirmLabel: 'Delete terminal',
});
