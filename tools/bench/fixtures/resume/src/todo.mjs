export class TodoStore {
  constructor() {
    this.items = [];
  }

  add(text) {
    const item = { id: this.items.length + 1, text, done: false };
    this.items.push(item);
    return item;
  }
}
