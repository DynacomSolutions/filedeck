/**
 * True while an input method editor (IME, e.g. Japanese, Chinese, Korean) is composing text.
 * Pressing Enter during composition accepts a candidate and must not commit or submit the field.
 */
export function isComposing(e: { nativeEvent?: { isComposing?: boolean; keyCode?: number }; isComposing?: boolean; keyCode?: number }): boolean {
  return Boolean(e.nativeEvent?.isComposing || e.isComposing || e.nativeEvent?.keyCode === 229 || e.keyCode === 229);
}
