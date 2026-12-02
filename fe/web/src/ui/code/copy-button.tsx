import { useCopyText } from '../operation-feedback/use-copy-text.ts';

export function CopyCodeButton({ text }: Readonly<{ text: string }>) {
  const { copy, status } = useCopyText(text);
  return <>
    <button type="button" onClick={() => { void copy(); }}>Copy code</button>
    <span role="status">{status}</span>
  </>;
}
