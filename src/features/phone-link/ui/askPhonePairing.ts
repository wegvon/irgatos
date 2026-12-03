import { ask } from "@tauri-apps/plugin-dialog";
import type { PairQuestion } from "../model/phoneLink";

/** Groups the six digits as the phone shows them: "123 456". */
export function spacedCode(code: string): string {
  return code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
}

/** Asks on the Mac whether a phone may pair; both screens show the same code. */
export function askPhonePairing(question: PairQuestion): Promise<boolean> {
  return ask(
    `${question.name} wants to connect to this Mac.\n\nCheck that the phone shows ${spacedCode(question.checkCode)}. Only allow your own phone: it can read and answer every chat here.`,
    { title: "Connect an iPhone?", kind: "warning", okLabel: "Allow", cancelLabel: "Don't allow" },
  );
}
