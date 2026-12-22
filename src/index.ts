// Forge function handlers (manifest.yml `function` modules point here).
// Dependencies are built per invocation: no tenant data is kept in module-level state.
import { randomUUID } from 'node:crypto';
import { asApp, asUser, authorize } from '@forge/api';
import { kvs } from '@forge/kvs';
import Resolver from '@forge/resolver';
import type { DashboardDeps } from './contract/dashboard';
import type { Deps } from './contract/service';
import { contextStatusAction } from './forge/actions';
import { forgePorts } from './forge/products';
import { resolverHandlers } from './forge/resolvers';
import { EntityContractStore } from './forge/store';
import { onPageEvent, onSchedule } from './forge/triggers';

function liveDeps(): DashboardDeps & Deps {
  return {
    store: new EntityContractStore(kvs),
    ...forgePorts({ asApp, asUser, authorize }),
    now: () => new Date().toISOString(),
    newId: randomUUID,
  };
}

const resolver = new Resolver();
for (const [name, fn] of Object.entries(resolverHandlers(liveDeps, liveDeps))) resolver.define(name, fn);

export const handler = resolver.getDefinitions();
export const pageEvent = onPageEvent(liveDeps);
export const agentStatus = contextStatusAction(liveDeps);
export const reconcileJob = () => onSchedule(liveDeps);
