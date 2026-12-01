/** Use the native keyboard event. Some browsers report 229 before isComposing is set. */
export function isImeKeyEvent(event: { isComposing?: boolean; keyCode?: number }): boolean {
  return event.isComposing === true || event.keyCode === 229;
}
