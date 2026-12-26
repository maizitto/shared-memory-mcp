/**
 * Page registry. Each page module exports `nav` ({ id, label, href, order }) and `mount(router, deps)`.
 * `pages` is the list the Studio server mounts by default: the ten sections, with import/export under Settings.
 * `nav` is the de-duplicated navigation derived from them (Settings and Transfer share one entry).
 * `deps` = { db, csrf, options, principal(), ollama(), readModel, actions, layout, http, errors, render(page, { status }) }.
 */
import * as start from './start.mjs';
import * as overview from './overview.mjs';
import * as library from './library.mjs';
import * as inbox from './inbox.mjs';
import * as health from './health.mjs';
import * as activity from './activity.mjs';
import * as context from './context.mjs';
import * as inspector from './inspector.mjs';
import * as trust from './trust.mjs';
import * as settings from './settings.mjs';
import * as transfer from './transfer.mjs';

export const pages = [start, overview, library, inbox, health, activity, context, inspector, trust, settings, transfer];
export const nav = [...new Map(pages.map(page => [page.nav.id, page.nav])).values()].sort((a, b) => a.order - b.order);
