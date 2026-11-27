// 音（NoteEvent）につける一意なIDを作る小さな道具。
// crypto.randomUUID は古いiPhone（iOS 15.3以前）に無いので使わず、
// 「起動ごとのランダムな接頭辞 + 連番」で重複しないIDを作る。

const prefix =
  Date.now().toString(36) + Math.floor(Math.random() * 0x100000).toString(36);
let counter = 0;

/** 例: "n-lq3k9x1abc-1a"（kind は "n" = 解析で見つけた音、"m" = MIDIから読んだ音 など） */
export function newNoteId(kind = 'n'): string {
  counter += 1;
  return `${kind}-${prefix}-${counter.toString(36)}`;
}
