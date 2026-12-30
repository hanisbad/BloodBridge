type Empty = Record<string, never>
type FileResult = { path: string, sha256: string }
type NoteId = { id: string }

export interface Operations {
  "ping": [Empty, { host: string }]
  "download.start": [{ url: string }, FileResult]
  "screenshot.save": [{ png: string }, FileResult]
  "ai.complete": [{ prompt: string }, { text: string }]
  "note.save": [{ text: string }, NoteId]
  "note.list": [Empty, { ids: string[] }]
  "note.get": [NoteId, { id: string, text: string }]
  "note.delete": [NoteId, NoteId]
}
