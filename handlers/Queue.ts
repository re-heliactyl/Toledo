export type QueueJob = (done: () => void) => void;

export class Queue {
  queue: QueueJob[];
  processing: boolean;

  constructor() {
    this.queue = [];
    this.processing = false;
  }

  addJob(job: QueueJob): void {
    this.queue.push(job);
    this.bumpQueue();
  }

  bumpQueue(): void {
    if (this.processing) return;
    const job = this.queue.shift();
    if (!job) return;
    const cb = (): void => {
      this.processing = false;
      this.bumpQueue();
    };
    this.processing = true;
    job(cb);
  }
}

export default Queue;
