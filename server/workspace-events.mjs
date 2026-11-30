const heartbeatMs = 20000;
const batchMs = 120;

export function makeWorkspaceEvents(log) {
  const projects = new Map();

  function subscribe(projectId, response, { authorized, snapshot, update, messageId, finished }) {
    let group = projects.get(projectId);
    if (!group) {
      group = { clients: new Set(), messages: new Map(), timer: undefined };
      projects.set(projectId, group);
    }
    const close = () => {
      group.clients.delete(client);
      if (!group.clients.size) {
        clearTimeout(group.timer);
        projects.delete(projectId);
      }
    };
    function send(frame) {
      if (response.destroyed || response.writableEnded) return;
      if (response.writableNeedDrain) {
        response.destroy();
        return;
      }
      response.write(frame);
    }
    function checkSession() {
      if (authorized()) return true;
      send('event: unavailable\ndata: ' + JSON.stringify({ error: '登录已过期，请重新登录。' }) + '\n\n');
      response.end();
      return false;
    }
    let previous;
    function deliver(event, read) {
      try {
        if (!checkSession()) return;
        const result = read();
        const data = JSON.stringify(result);
        if (messageId === undefined || data !== previous) send('event: ' + event + '\ndata: ' + data + '\n\n');
        if (messageId !== undefined) previous = data;
        if (finished?.(result)) response.end();
      } catch (error) {
        if (error.statusCode === 404) {
          send('event: unavailable\ndata: ' + JSON.stringify({ error: error.message }) + '\n\n');
          response.end();
        } else {
          log.error({ name: error.name, code: error.code }, 'Could not stream workspace update');
          response.end();
        }
      }
    }
    const client = {
      update: (messages) => {
        if (messageId === undefined || messages.has(messageId)) deliver('update', () => update(messages));
      },
      refresh: (clearedChat) => deliver('snapshot', () => ({ ...snapshot(), ...(clearedChat !== undefined ? { clearedChat } : {}) })),
      keepAlive() {
        try {
          if (checkSession()) send(': keepalive\n\n');
        } catch {
          response.end();
        }
      },
      end: () => response.end()
    };
    group.clients.add(client);
    response.once('close', close);
    send('retry: 1500\n\n');
    deliver('snapshot', snapshot);
  }

  const heartbeat = setInterval(() => {
    for (const { clients } of projects.values()) for (const client of clients) client.keepAlive();
  }, heartbeatMs);
  heartbeat.unref();

  return {
    subscribe,
    invalidate(projectId, clearedChat) {
      const group = projects.get(projectId);
      if (group) for (const client of group.clients) client.refresh(clearedChat);
    },
    notify(projectId, messageId, chat) {
      const group = projects.get(projectId);
      if (!group) return;
      if (messageId) group.messages.set(messageId, chat);
      group.timer ??= setTimeout(() => {
        group.timer = undefined;
        const messages = group.messages;
        group.messages = new Map();
        for (const client of group.clients) client.update(messages);
      }, batchMs);
    },
    close() {
      clearInterval(heartbeat);
      for (const group of projects.values()) {
        clearTimeout(group.timer);
        for (const client of group.clients) client.end();
      }
      projects.clear();
    }
  };
}
