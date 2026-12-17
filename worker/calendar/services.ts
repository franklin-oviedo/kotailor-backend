import type { Database as LegacyDatabase } from '../../src/database/database.js';
import { CalendarConnectionService } from '../../src/calendar/calendar-connection.service.js';
import { CalendarListService } from '../../src/calendar/calendar-list.service.js';
import { CalendarSelectionService } from '../../src/calendar/calendar-selection.service.js';
import { CalendarTokenCipher } from '../../src/calendar/calendar-token-cipher.js';
import { CalendarSyncService } from '../../src/calendar/calendar-sync.service.js';
import { CalendarMoveService } from '../../src/calendar/calendar-move.service.js';
import { CalendarSyncQueueService } from '../../src/calendar/calendar-sync-queue.service.js';
import { GoogleCalendarEvents } from '../../src/calendar/google-calendar-events.js';
import { GoogleCalendarList } from '../../src/calendar/google-calendar-list.js';
import { GoogleCalendarOAuth } from '../../src/calendar/google-calendar-oauth.js';
import type { Database } from '../internal/common.js';
import { PrismaPgPool } from '../finance/pg-adapter.js';
import type { CalendarConfig } from './config.js';
import { createCalendarClients, createCalendarOAuthClient } from './google.js';

export function calendarServices(db: Database, config: CalendarConfig) {
  const database = Object.assign(Object.create(null), { pool: new PrismaPgPool(db) }) as LegacyDatabase;
  const cipher = new CalendarTokenCipher(config);
  const clients = createCalendarClients(config);
  const oauth = new GoogleCalendarOAuth(config, createCalendarOAuthClient(config));
  const calendars = new CalendarListService(database, cipher, new GoogleCalendarList(clients.list));
  const events = new GoogleCalendarEvents(clients.events);
  const sync = new CalendarSyncService(database, cipher, events);
  const move = new CalendarMoveService(database, cipher, events);
  return {
    connections: new CalendarConnectionService(database, oauth, cipher),
    calendars,
    selection: new CalendarSelectionService(database, calendars),
    sync,
    move,
    queue: new CalendarSyncQueueService(database, sync, move),
  };
}
