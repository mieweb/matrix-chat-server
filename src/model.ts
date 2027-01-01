export type Content = Record<string, unknown>
export interface RoomEvent {
  event_id: string
  room_id: string
  type: string
  sender: string
  origin_server_ts: number
  content: Content
  state_key?: string
  unsigned?: Content
}
export interface Room {
  graph?: import('./federation/room-graph.js').Graph
  id: string
  creator: string
  events: RoomEvent[]
}
export interface RoomData {
  rooms: Room[]
  transactions: Record<string, string>
}
export interface RoomContext {
  mediaEnabled?: boolean
  data: RoomData
  userId: string
  deviceId: string
  serverName: string
  method: string
  path: string[] // decoded segments AFTER /_matrix/client/v3/
  query: URLSearchParams
  body: Content
  now: number
  signEvent?: (room: Room, event: RoomEvent) => void
  validateEvent: (previous: RoomEvent[], next: RoomEvent) => void // throws on invalid reconfirm
}
