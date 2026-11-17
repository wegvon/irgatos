/**
 * Lets a surface far from the app shell (the Plan tab) hand something to the
 * main Irgat without threading a callback through every pane in between.
 * The app registers its own handler while it is mounted.
 */
type Ask = (text: string) => Promise<void>;

let current: Ask | undefined;

export function registerMainIrgatAsk(ask: Ask | undefined): void {
  current = ask;
}

export function canAskMainIrgat(): boolean {
  return current !== undefined;
}

export async function askMainIrgat(text: string): Promise<void> {
  if (!current) throw new Error("There is no main Irgat to hand this to");
  await current(text);
}
