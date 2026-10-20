// A per-session event fan-out to the browser tabs viewing it (Server-Sent Events).
// Events since the start of the current turn are kept so a tab that opens or
// reloads mid-turn can catch up.
export class Channel {
  constructor() {
    this.clients = new Set();
    this.backlog = [];
  }

  subscribe(res) {
    for (const event of this.backlog) write(res, event);
    this.clients.add(res);
    res.on('close', () => this.clients.delete(res));
  }

  emit(event) {
    this.backlog.push(event);
    for (const res of this.clients) write(res, event);
  }

  // Called when a turn ends: its messages are in the transcript file by now.
  clearBacklog() {
    this.backlog = [];
  }
}

function write(res, event) {
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}
