// ===== dist/advisory-lock.d.ts =====
import type { Pool, PoolClient } from "pg";
export declare const DEFAULT_LOCK_TIMEOUT_MS = 30000;
export declare class AdvisoryLockTimeoutError extends Error {
    constructor(message: string, cause: unknown);
}
export declare class AdvisoryLockUnavailableError extends Error {
    constructor(message: string, cause: unknown);
}
export interface AdvisoryLockErrorFactories {
    timeout: (waitedMs: number, cause: unknown) => Error;
    unavailable: (cause: unknown) => Error;
}
export declare function acquireAdvisoryLock(pool: Pool, lockKey: bigint, lockTimeoutMs: number, errors: AdvisoryLockErrorFactories): Promise<{
    client: PoolClient;
    waitedMs: number;
}>;
export declare function acquireAdvisoryLockOnClient(client: PoolClient, lockKey: bigint, errors: AdvisoryLockErrorFactories): Promise<number>;
export declare function deriveAdvisoryLockKey(seed: string): bigint;
export declare function releaseAdvisoryLockOnClient(client: PoolClient, lockKey: bigint): Promise<void>;
export declare function releaseAdvisoryLock(client: PoolClient, lockKey: bigint): Promise<void>;

// ===== dist/client.d.ts =====
import { Pool, type PoolConfig } from "pg";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import * as schema from "./schema.js";
import { type SchemaNamespaceOptions } from "./schema-namespace.js";
export type Db = NodePgDatabase<typeof schema>;
export interface PostgresClient {
    pool: Pool;
    db: Db;
}
export declare function createPostgresClient(connectionString: string, config?: PoolConfig & SchemaNamespaceOptions & {
    onPoolError?: ((error: Error) => void) | undefined;
}): PostgresClient;
export declare function closePostgresClient(client: PostgresClient): Promise<void>;

// ===== dist/content-hash.d.ts =====
export declare function sha256Hex(content: string): string;

// ===== dist/cross-tenant-reference-detection.d.ts =====
import type { Pool } from "pg";
export declare const CROSS_TENANT_REFERENCE_KINDS: readonly [
    "recall_usages",
    "memories.source_observation_id",
    "memories.contested_with_id",
    "memories.superseded_by_id"
];
export type CrossTenantReferenceKind = (typeof CROSS_TENANT_REFERENCE_KINDS)[number];
export interface MemoryReferenceMismatch {
    id: string;
    tenantId: string;
    targetId: string;
    targetTenantId: string;
}
export interface RecallUsageMismatch {
    tenantId: string;
    recallId: string;
    memoryId: string;
    recallTenantId: string;
    memoryTenantId: string;
}
export type CrossTenantReferenceFinding = {
    kind: "recall_usages";
    count: number;
    samples: RecallUsageMismatch[];
} | {
    kind: Exclude<CrossTenantReferenceKind, "recall_usages">;
    count: number;
    samples: MemoryReferenceMismatch[];
};
export interface FindCrossTenantReferencesOptions {
    schema?: string;
    sampleLimit?: number;
}
export interface FindCrossTenantReferencesResult {
    total: number;
    findings: CrossTenantReferenceFinding[];
}
export declare function findCrossTenantReferences(pool: Pool, options?: FindCrossTenantReferencesOptions): Promise<FindCrossTenantReferencesResult>;

// ===== dist/embedding-space-table.d.ts =====
import type { EmbeddingSpaceId } from "@mnemora/core";
export declare const EMBEDDING_SPACE_TABLE_PREFIX = "memory_embeddings_";
export declare function embeddingSpaceTableName(space: EmbeddingSpaceId): string;
export declare function embeddingSpaceIndexName(space: EmbeddingSpaceId): string;
export declare function embeddingSpaceZeroNormIndexName(space: EmbeddingSpaceId): string;
export declare function embeddingSpaceMemoryIdIndexName(space: EmbeddingSpaceId): string;
export declare function assertSafeIdentifier(identifier: string): void;

// ===== dist/event-store.d.ts =====
import type { Ctx, EventFilter, EventId, EventStore, MemoryEvent, NewMemoryEvent } from "@mnemora/core";
import type { Db } from "./client.js";
export declare class PostgresEventStore implements EventStore {
    private readonly db;
    constructor(db: Db);
    append(ctx: Ctx, event: NewMemoryEvent): Promise<MemoryEvent>;
    get(ctx: Ctx, id: EventId): Promise<MemoryEvent | null>;
    list(ctx: Ctx, filter: EventFilter): Promise<MemoryEvent[]>;
}

// ===== dist/index.d.ts =====
export * from "./client.js";
export * from "./advisory-lock.js";
export * from "./memory-store.js";
export * from "./relation-store.js";
export * from "./vector-store.js";
export * from "./lexical-store.js";
export * from "./trigram-lexical-store.js";
export * from "./event-store.js";
export * from "./outbox-store.js";
export * from "./tenant-settings-store.js";
export * from "./migrate.js";
export * from "./pgvector-capability.js";
export * from "./vector-space.js";
export * from "./embedding-space-table.js";
export * from "./content-hash.js";
export * from "./schema-namespace.js";
export * from "./cross-tenant-reference-detection.js";

// ===== dist/lexical-store.d.ts =====
import type { SQL } from "drizzle-orm";
import type { Ctx, LexicalFilter, LexicalHit, LexicalStore } from "@mnemora/core";
import type { Db } from "./client.js";
export declare function buildLexicalSearchSelect(query: string, opts: {
    limit: number;
    filter: LexicalFilter;
    ctxTenantId?: string | undefined;
}): SQL;
export declare class PostgresLexicalStore implements LexicalStore {
    private readonly db;
    constructor(db: Db);
    search(ctx: Ctx, query: string, opts: {
        limit: number;
        filter: LexicalFilter;
    }): Promise<LexicalHit[]>;
}

// ===== dist/memory-store.d.ts =====
import type { SQL } from "drizzle-orm";
import type { AggregateScopeOptions, ArchiveDecayedOptions, ArchiveDecayedResult, ClaimKey, Ctx, EmbeddingStatus, EraseTenantStoreOptions, EraseTenantStoreResult, EventActor, LabelSummary, Memory, MemoryEvent, MemoryId, MemoryStatus, MemoryStore, NewMemory, NewMemoryEvent, NewObservation, NewRecallRecord, Observation, ObservationId, OutboxJobKind, OutboxJobRecord, PurgeExpiredEventsByRetentionOptions, PurgeExpiredEventsByRetentionOutcome, PurgeExpiredEventsOptions, PurgeExpiredRecallsOptions, PurgeExpiredRecallsResult, PurgeExpiredEventsResult, RecallId, RecallRecord, RecallScope, ReinforceOptions, RequeueEmbedJobsOptions, RequeueEmbedJobsResult, ScopeAggregate } from "@mnemora/core";
import type { Db } from "./client.js";
export declare class PostgresMemoryStore implements MemoryStore {
    private readonly db;
    constructor(db: Db);
    private upsertProposedLabels;
    createObservation(ctx: Ctx, input: NewObservation): Promise<Observation>;
    getObservation(ctx: Ctx, id: ObservationId): Promise<Observation | null>;
    createObservationWithOutbox(ctx: Ctx, input: NewObservation, jobKinds: OutboxJobKind[], opts?: {
        now?: Date | undefined;
        claimedBy?: string | undefined;
    }): Promise<{
        observation: Observation;
        created: boolean;
        jobs: OutboxJobRecord[];
    }>;
    createMemory(ctx: Ctx, input: NewMemory): Promise<Memory>;
    private insertMemoryWithOutboxRows;
    createMemoryWithOutbox(ctx: Ctx, input: NewMemory, jobKinds: OutboxJobKind[], opts?: {
        now?: Date | undefined;
        abortIfForgotten?: ReadonlyArray<MemoryId> | undefined;
        abortIfSuperseded?: ReadonlyArray<MemoryId> | undefined;
    }): Promise<{
        memory: Memory;
        created: boolean;
        jobs: OutboxJobRecord[];
    }>;
    createMemoriesWithOutboxAndEvents(ctx: Ctx, news: ReadonlyArray<{
        input: NewMemory;
        jobKinds: OutboxJobKind[];
    }>, buildCreatedEvent: (memory: Memory, dropped: ReadonlyArray<{
        index: number;
        error: unknown;
    }>) => NewMemoryEvent, opts?: {
        now?: Date | undefined;
        abortIfForgotten?: ReadonlyArray<MemoryId> | undefined;
        abortIfSuperseded?: ReadonlyArray<MemoryId> | undefined;
    }): Promise<{
        written: Array<{
            index: number;
            memory: Memory;
            created: boolean;
            jobs: OutboxJobRecord[];
        }>;
        dropped: Array<{
            index: number;
            error: unknown;
        }>;
    }>;
    get(ctx: Ctx, id: MemoryId): Promise<Memory | null>;
    getMany(ctx: Ctx, ids: MemoryId[]): Promise<Memory[]>;
    listBySourceObservation(ctx: Ctx, observationId: ObservationId, extractorVersion: string | null): Promise<Memory[]>;
    listBySourceObservationAllVersions(ctx: Ctx, observationId: ObservationId): Promise<Memory[]>;
    updateStatus(ctx: Ctx, id: MemoryId, status: MemoryStatus, opts?: {
        supersededById?: MemoryId | undefined;
        expectedStatus?: MemoryStatus | undefined;
    }): Promise<Memory>;
    updateStatusWithEvent(ctx: Ctx, id: MemoryId, status: MemoryStatus, opts: {
        supersededById?: MemoryId | undefined;
        expectedStatus?: MemoryStatus | undefined;
    }, event: NewMemoryEvent): Promise<{
        memory: Memory;
        event: MemoryEvent;
    }>;
    supersedeWithNewMemories(ctx: Ctx, news: ReadonlyArray<{
        input: NewMemory;
        jobKinds: OutboxJobKind[];
    }>, supersede: ReadonlyArray<{
        id: MemoryId;
        supersededByIndex: number;
        expectedStatus?: MemoryStatus | undefined;
        event: NewMemoryEvent;
    }>, opts?: {
        now?: Date | undefined;
        abortIfForgotten?: ReadonlyArray<MemoryId> | undefined;
        abortIfSuperseded?: ReadonlyArray<MemoryId> | undefined;
        abortIfAllConflicted?: boolean | undefined;
        buildCreatedEvent?: ((memory: Memory, index: number) => NewMemoryEvent) | undefined;
    }): Promise<{
        created: Array<{
            memory: Memory;
            created: boolean;
            jobs: OutboxJobRecord[];
        }>;
        superseded: MemoryEvent[];
        conflicted: Array<{
            id: MemoryId;
            observedStatus: MemoryStatus;
        }>;
        createdEventsWritten?: true;
    }>;
    private purgeExpiredEventsBody;
    purgeExpiredEvents(ctx: Ctx, opts: PurgeExpiredEventsOptions): Promise<PurgeExpiredEventsResult>;
    purgeExpiredEventsByRetention(ctx: Ctx, opts: PurgeExpiredEventsByRetentionOptions): Promise<PurgeExpiredEventsByRetentionOutcome>;
    purgeExpiredRecalls(ctx: Ctx, opts: PurgeExpiredRecallsOptions): Promise<PurgeExpiredRecallsResult>;
    private purgeExpiredRecallsBody;
    setEmbeddingStatus(ctx: Ctx, id: MemoryId, status: EmbeddingStatus): Promise<Memory>;
    supportsAddOwnSubjectSeq(): boolean;
    reinforce(ctx: Ctx, id: MemoryId, at: Date, opts?: ReinforceOptions): Promise<Memory>;
    reinforceMany(ctx: Ctx, ids: MemoryId[], at: Date, opts?: ReinforceOptions): Promise<Memory[]>;
    private reinforceManyOn;
    recordUsage(ctx: Ctx, recallId: RecallId, memoryIds: MemoryId[]): Promise<{
        insertedMemoryIds: MemoryId[];
    }>;
    recordUsageAndReinforce(ctx: Ctx, recallId: RecallId, memoryIds: MemoryId[], at: Date, opts?: ReinforceOptions): Promise<{
        insertedMemoryIds: MemoryId[];
    }>;
    private recordUsageOn;
    aggregateScope(ctx: Ctx, scope: RecallScope, opts?: AggregateScopeOptions): Promise<ScopeAggregate>;
    createRecall(ctx: Ctx, record: NewRecallRecord): Promise<RecallId>;
    getRecall(ctx: Ctx, id: RecallId): Promise<RecallRecord | null>;
    requeueEmbedJobs(ctx: Ctx, opts: RequeueEmbedJobsOptions, writeOpts?: {
        now?: Date | undefined;
    }): Promise<RequeueEmbedJobsResult>;
    archiveDecayed(ctx: Ctx, opts: ArchiveDecayedOptions): Promise<ArchiveDecayedResult>;
    purgeMemory(ctx: Ctx, id: MemoryId, tombstone: {
        content: string;
        digest: string;
    }, event: NewMemoryEvent): Promise<{
        memory: Memory;
        event: MemoryEvent;
    }>;
    scrubPurged(ctx: Ctx, memoryIds: readonly MemoryId[]): Promise<void>;
    markContestedPair(ctx: Ctx, first: {
        id: MemoryId;
        event: NewMemoryEvent;
    }, second: {
        id: MemoryId;
        event: NewMemoryEvent;
    }): Promise<{
        first: Memory;
        second: Memory;
        events: [
            MemoryEvent,
            MemoryEvent
        ];
    }>;
    findActiveByClaimKey(ctx: Ctx, query: {
        subjectId: string | null;
        claimKey: ClaimKey;
        excludeMemoryId: MemoryId;
        contentHash: string;
        validFrom: Date | null;
        validUntil: Date | null;
    }): Promise<Memory[]>;
    findContestedByClaimKey(ctx: Ctx, query: {
        subjectId: string | null;
        claimKey: ClaimKey;
        excludeMemoryId: MemoryId;
        contentHash: string;
        validFrom: Date | null;
        validUntil: Date | null;
    }): Promise<Memory[]>;
    listActiveClaimPredicates(ctx: Ctx, query: {
        subjectId: string | null;
        limit: number;
    }): Promise<string[]>;
    resolveContestedPair(ctx: Ctx, first: {
        id: MemoryId;
        status: "active" | "superseded";
        supersededById?: MemoryId | undefined;
        event: NewMemoryEvent;
    }, second: {
        id: MemoryId;
        status: "active" | "superseded";
        supersededById?: MemoryId | undefined;
        event: NewMemoryEvent;
    }): Promise<{
        first: Memory;
        second: Memory;
        events: [
            MemoryEvent,
            MemoryEvent
        ];
    }>;
    resolveOrphanedContested(ctx: Ctx, survivor: {
        id: MemoryId;
        contestedWithId: MemoryId;
        event: NewMemoryEvent;
    }): Promise<{
        memory: Memory;
        event: MemoryEvent;
    }>;
    markContestedGroup(ctx: Ctx, members: ReadonlyArray<{
        id: MemoryId;
        event: NewMemoryEvent;
    }>): Promise<{
        members: Memory[];
        events: MemoryEvent[];
    }>;
    resolveContestedGroup(ctx: Ctx, members: ReadonlyArray<{
        id: MemoryId;
        status: "active" | "superseded";
        supersededById?: MemoryId | undefined;
        event: NewMemoryEvent;
    }>): Promise<{
        members: Memory[];
        events: MemoryEvent[];
    }>;
    restoreSupersededBy(ctx: Ctx, supersededById: MemoryId, event: {
        reason?: string | undefined;
        actor?: EventActor | undefined;
        at: Date;
    }, filter?: {
        onlyMemoryIds?: MemoryId[] | undefined;
    }): Promise<{
        restored: Memory[];
    }>;
    previewRestoreSupersededBy(ctx: Ctx, supersededById: MemoryId, filter?: {
        onlyMemoryIds?: MemoryId[] | undefined;
    }): Promise<{
        candidates: Array<{
            memoryId: MemoryId;
            supersededReason: string | null;
        }>;
    }>;
    listLabels(ctx: Ctx): Promise<LabelSummary[]>;
    registerLabel(ctx: Ctx, name: string): Promise<LabelSummary>;
    eraseTenant(ctx: Ctx, opts: EraseTenantStoreOptions): Promise<EraseTenantStoreResult>;
    private eraseTenantBody;
}
export declare function buildArchiveDecayedTargetSelect(ctx: Ctx, opts: ArchiveDecayedOptions): SQL;
export declare function buildRequeueEmbedTargetSelect(ctx: Ctx, opts: RequeueEmbedJobsOptions): SQL | null;
export declare function buildPurgeExpiredEventsTargetSelect(ctx: Ctx, opts: PurgeExpiredEventsOptions): SQL;
export declare function buildPurgeExpiredRecallsTargetSelect(ctx: Ctx, opts: PurgeExpiredRecallsOptions, lock?: boolean): SQL;

// ===== dist/migrate.d.ts =====
import type { Pool } from "pg";
import { DEFAULT_MIGRATIONS_DIR } from "./migrations-dir.cjs";
import { AdvisoryLockTimeoutError, AdvisoryLockUnavailableError } from "./advisory-lock.js";
import { type SchemaNamespaceOptions } from "./schema-namespace.js";
export { DEFAULT_MIGRATIONS_DIR };
export declare const MIGRATION_LOCK_KEY = 7190158676462701299n;
export declare const EXTENSION_LOCK_KEY = -1670586062650017388n;
export declare const REQUIRED_EXTENSIONS: readonly [
    "vector",
    "btree_gin",
    "pgcrypto"
];
export declare function matchCreateExtensionLines(sql: string): Array<{
    readonly line: string;
    readonly name: string;
}>;
export declare function stripCreateExtensionStatements(sql: string): {
    readonly sql: string;
    readonly removed: readonly string[];
};
export type ExtensionMode = "create" | "verify";
export declare class MissingExtensionsError extends Error {
    readonly missing: readonly string[];
    constructor(missing: readonly string[], extensionSchema: string | undefined);
}
export interface RunMigrationsOptions extends SchemaNamespaceOptions {
    lockTimeoutMs?: number | undefined;
    lockKey?: bigint | undefined;
    extensionMode?: ExtensionMode | undefined;
}
export declare function migrationLockKeyFor(schema?: string): bigint;
export interface RunMigrationsResult {
    applied: string[];
    lock: {
        waitedMs: number;
    };
    extensionCheck?: {
        verified: readonly string[];
    };
}
export declare class MigrationLockTimeoutError extends AdvisoryLockTimeoutError {
    constructor(waitedMs: number, cause: unknown);
}
export declare class MigrationLockUnavailableError extends AdvisoryLockUnavailableError {
    constructor(cause: unknown);
}
export declare function listMigrationFiles(migrationsDir: string): string[];
export declare function runMigrations(pool: Pool, migrationsDir?: string, options?: RunMigrationsOptions): Promise<RunMigrationsResult>;
export interface AnalyzeMemoriesOptions {
    schema?: string | undefined;
}
export interface AnalyzeMemoriesResult {
    table: string;
}
export declare function runAnalyzeMemories(pool: Pool, options?: AnalyzeMemoriesOptions): Promise<AnalyzeMemoriesResult>;

// ===== dist/migrations-dir.d.cts =====
export declare const DEFAULT_MIGRATIONS_DIR: string;

// ===== dist/outbox-store.d.ts =====
import { type SQL } from "drizzle-orm";
import { type ClaimOutboxJobsOptions, type Ctx, type EraseTenantResult, type EraseTenantStoreOptions, type OutboxJobRecord, type OutboxStore, type PurgeCompletedJobsOptions, type PurgeCompletedJobsResult } from "@mnemora/core";
import type { Db } from "./client.js";
export declare class PostgresOutboxStore implements OutboxStore {
    private readonly db;
    constructor(db: Db);
    claimBatch(ctx: Ctx, opts: ClaimOutboxJobsOptions): Promise<OutboxJobRecord[]>;
    complete(ctx: Ctx, jobId: string, expectedAttempts: number, opts?: {
        at?: Date | undefined;
    }): Promise<void>;
    fail(ctx: Ctx, jobId: string, error: string, expectedAttempts: number, opts?: {
        at?: Date | undefined;
    }): Promise<void>;
    private raiseIfLeaseConflict;
    eraseTenant(ctx: Ctx, opts: EraseTenantStoreOptions): Promise<EraseTenantResult>;
    purgeCompletedJobs(ctx: Ctx, opts: PurgeCompletedJobsOptions): Promise<PurgeCompletedJobsResult>;
}
export declare function buildPurgeCompletedJobsTargetSelect(ctx: Ctx, opts: PurgeCompletedJobsOptions, lock?: boolean): SQL;

// ===== dist/pgvector-capability.d.ts =====
export declare const PGVECTOR_CAPABILITY_QUERY = "SELECT ext.extversion AS extversion, s.vartype AS vartype, s.enumvals AS enumvals\nFROM (SELECT '[0]'::vector AS probe) AS load\nLEFT JOIN pg_extension ext ON ext.extname = 'vector'\nLEFT JOIN pg_settings s ON s.name = 'hnsw.iterative_scan'";
export interface PgvectorCapabilityRow {
    extversion: string | null;
    vartype: string | null;
    enumvals: readonly string[] | null;
}
export declare const PGVECTOR_REQUIRED_VERSION = "0.8.0";
export type PgvectorMissingCapability = "hnsw.iterative_scan";
export declare class PgvectorVersionUnsupportedError extends Error {
    readonly installed: string | undefined;
    readonly required: string;
    readonly missingCapability: PgvectorMissingCapability;
    constructor(installed: string | undefined);
}
export declare function assertPgvectorCapabilityRow(row: PgvectorCapabilityRow | undefined): void;
export declare function assertPgvectorCapabilityViaQuery(queryable: {
    query(text: string): Promise<{
        rows: unknown[];
    }>;
}): Promise<void>;

// ===== dist/relation-store.d.ts =====
import type { Ctx, MemoryId, Relation, RelationKind, RelationStore } from "@mnemora/core";
import type { Db } from "./client.js";
export declare class PostgresRelationStore implements RelationStore {
    private readonly db;
    constructor(db: Db);
    link(ctx: Ctx, kind: RelationKind, fromId: MemoryId, toId: MemoryId): Promise<void>;
    unlink(ctx: Ctx, kind: RelationKind, fromId: MemoryId, toId: MemoryId): Promise<void>;
    listRelatedMany(ctx: Ctx, memoryIds: readonly MemoryId[], kind?: RelationKind): Promise<Relation[][]>;
    listRelated(ctx: Ctx, memoryId: MemoryId, kind?: RelationKind): Promise<Relation[]>;
}

// ===== dist/schema-namespace.d.ts =====
export declare const DEFAULT_EXTENSION_SCHEMA = "public";
export interface SchemaNamespaceOptions {
    schema?: string | undefined;
    extensionSchema?: string | undefined;
}
export declare function assertSafeSchemaName(schema: string): void;
export declare function qualify(schema: string | undefined, name: string): string;
export declare function qualifiedLiteral(schema: string | undefined, name: string): string;
export declare function searchPathFor(schema: string, extensionSchema: string): string;

// ===== dist/schema.d.ts =====
export declare const observations: import("drizzle-orm/pg-core").PgTableWithColumns<{
    name: "observations";
    schema: undefined;
    columns: {
        id: import("drizzle-orm/pg-core").PgColumn<{
            name: "id";
            tableName: "observations";
            dataType: "string";
            columnType: "PgUUID";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: true;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        tenantId: import("drizzle-orm/pg-core").PgColumn<{
            name: "tenant_id";
            tableName: "observations";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        subjectId: import("drizzle-orm/pg-core").PgColumn<{
            name: "subject_id";
            tableName: "observations";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        externalId: import("drizzle-orm/pg-core").PgColumn<{
            name: "external_id";
            tableName: "observations";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        kind: import("drizzle-orm/pg-core").PgColumn<{
            name: "kind";
            tableName: "observations";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        payload: import("drizzle-orm/pg-core").PgColumn<{
            name: "payload";
            tableName: "observations";
            dataType: "json";
            columnType: "PgJsonb";
            data: unknown;
            driverParam: unknown;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        occurredAt: import("drizzle-orm/pg-core").PgColumn<{
            name: "occurred_at";
            tableName: "observations";
            dataType: "date";
            columnType: "PgTimestamp";
            data: Date;
            driverParam: string;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        recordedAt: import("drizzle-orm/pg-core").PgColumn<{
            name: "recorded_at";
            tableName: "observations";
            dataType: "date";
            columnType: "PgTimestamp";
            data: Date;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        validFrom: import("drizzle-orm/pg-core").PgColumn<{
            name: "valid_from";
            tableName: "observations";
            dataType: "date";
            columnType: "PgTimestamp";
            data: Date;
            driverParam: string;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        validUntil: import("drizzle-orm/pg-core").PgColumn<{
            name: "valid_until";
            tableName: "observations";
            dataType: "date";
            columnType: "PgTimestamp";
            data: Date;
            driverParam: string;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
    };
    dialect: "pg";
}>;
export declare const memories: import("drizzle-orm/pg-core").PgTableWithColumns<{
    name: "memories";
    schema: undefined;
    columns: {
        id: import("drizzle-orm/pg-core").PgColumn<{
            name: "id";
            tableName: "memories";
            dataType: "string";
            columnType: "PgUUID";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: true;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        tenantId: import("drizzle-orm/pg-core").PgColumn<{
            name: "tenant_id";
            tableName: "memories";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        subjectId: import("drizzle-orm/pg-core").PgColumn<{
            name: "subject_id";
            tableName: "memories";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        sourceObservationId: import("drizzle-orm/pg-core").PgColumn<{
            name: "source_observation_id";
            tableName: "memories";
            dataType: "string";
            columnType: "PgUUID";
            data: string;
            driverParam: string;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        extractorVersion: import("drizzle-orm/pg-core").PgColumn<{
            name: "extractor_version";
            tableName: "memories";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        content: import("drizzle-orm/pg-core").PgColumn<{
            name: "content";
            tableName: "memories";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        contentHash: import("drizzle-orm/pg-core").PgColumn<{
            name: "content_hash";
            tableName: "memories";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        digest: import("drizzle-orm/pg-core").PgColumn<{
            name: "digest";
            tableName: "memories";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        digestSource: import("drizzle-orm/pg-core").PgColumn<{
            name: "digest_source";
            tableName: "memories";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        provenanceKind: import("drizzle-orm/pg-core").PgColumn<{
            name: "provenance_kind";
            tableName: "memories";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        provenance: import("drizzle-orm/pg-core").PgColumn<{
            name: "provenance";
            tableName: "memories";
            dataType: "json";
            columnType: "PgJsonb";
            data: unknown;
            driverParam: unknown;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        status: import("drizzle-orm/pg-core").PgColumn<{
            name: "status";
            tableName: "memories";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        supersededById: import("drizzle-orm/pg-core").PgColumn<{
            name: "superseded_by_id";
            tableName: "memories";
            dataType: "string";
            columnType: "PgUUID";
            data: string;
            driverParam: string;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        contestedWithId: import("drizzle-orm/pg-core").PgColumn<{
            name: "contested_with_id";
            tableName: "memories";
            dataType: "string";
            columnType: "PgUUID";
            data: string;
            driverParam: string;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        tags: import("drizzle-orm/pg-core").PgColumn<{
            name: "tags";
            tableName: "memories";
            dataType: "array";
            columnType: "PgArray";
            data: string[];
            driverParam: string | string[];
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: import("drizzle-orm").Column<{
                name: "tags";
                tableName: "memories";
                dataType: "string";
                columnType: "PgText";
                data: string;
                driverParam: string;
                notNull: false;
                hasDefault: false;
                isPrimaryKey: false;
                isAutoincrement: false;
                hasRuntimeDefault: false;
                enumValues: [
                    string,
                    ...string[]
                ];
                baseColumn: never;
                identity: undefined;
                generated: undefined;
            }, {}, {}>;
            identity: undefined;
            generated: undefined;
        }, {}, {
            baseBuilder: import("drizzle-orm/pg-core").PgColumnBuilder<{
                name: "tags";
                dataType: "string";
                columnType: "PgText";
                data: string;
                enumValues: [
                    string,
                    ...string[]
                ];
                driverParam: string;
            }, {}, {}, import("drizzle-orm").ColumnBuilderExtraConfig>;
            size: undefined;
        }>;
        occurredAt: import("drizzle-orm/pg-core").PgColumn<{
            name: "occurred_at";
            tableName: "memories";
            dataType: "date";
            columnType: "PgTimestamp";
            data: Date;
            driverParam: string;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        recordedAt: import("drizzle-orm/pg-core").PgColumn<{
            name: "recorded_at";
            tableName: "memories";
            dataType: "date";
            columnType: "PgTimestamp";
            data: Date;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        lastReinforcedAt: import("drizzle-orm/pg-core").PgColumn<{
            name: "last_reinforced_at";
            tableName: "memories";
            dataType: "date";
            columnType: "PgTimestamp";
            data: Date;
            driverParam: string;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        validFrom: import("drizzle-orm/pg-core").PgColumn<{
            name: "valid_from";
            tableName: "memories";
            dataType: "date";
            columnType: "PgTimestamp";
            data: Date;
            driverParam: string;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        validUntil: import("drizzle-orm/pg-core").PgColumn<{
            name: "valid_until";
            tableName: "memories";
            dataType: "date";
            columnType: "PgTimestamp";
            data: Date;
            driverParam: string;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        strength: import("drizzle-orm/pg-core").PgColumn<{
            name: "strength";
            tableName: "memories";
            dataType: "number";
            columnType: "PgReal";
            data: number;
            driverParam: string | number;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        halfLifeHours: import("drizzle-orm/pg-core").PgColumn<{
            name: "half_life_hours";
            tableName: "memories";
            dataType: "number";
            columnType: "PgReal";
            data: number;
            driverParam: string | number;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        decayFloorAt: import("drizzle-orm/pg-core").PgColumn<{
            name: "decay_floor_at";
            tableName: "memories";
            dataType: "date";
            columnType: "PgTimestamp";
            data: Date;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        decayBaseSeq: import("drizzle-orm/pg-core").PgColumn<{
            name: "decay_base_seq";
            tableName: "memories";
            dataType: "number";
            columnType: "PgBigInt53";
            data: number;
            driverParam: string | number;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        decayFloorSeq: import("drizzle-orm/pg-core").PgColumn<{
            name: "decay_floor_seq";
            tableName: "memories";
            dataType: "number";
            columnType: "PgBigInt53";
            data: number;
            driverParam: string | number;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        halfLifeRecalls: import("drizzle-orm/pg-core").PgColumn<{
            name: "half_life_recalls";
            tableName: "memories";
            dataType: "number";
            columnType: "PgReal";
            data: number;
            driverParam: string | number;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        embeddingStatus: import("drizzle-orm/pg-core").PgColumn<{
            name: "embedding_status";
            tableName: "memories";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        purgedAt: import("drizzle-orm/pg-core").PgColumn<{
            name: "purged_at";
            tableName: "memories";
            dataType: "date";
            columnType: "PgTimestamp";
            data: Date;
            driverParam: string;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        createdAt: import("drizzle-orm/pg-core").PgColumn<{
            name: "created_at";
            tableName: "memories";
            dataType: "date";
            columnType: "PgTimestamp";
            data: Date;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        updatedAt: import("drizzle-orm/pg-core").PgColumn<{
            name: "updated_at";
            tableName: "memories";
            dataType: "date";
            columnType: "PgTimestamp";
            data: Date;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
    };
    dialect: "pg";
}>;
export declare const memoryEvents: import("drizzle-orm/pg-core").PgTableWithColumns<{
    name: "memory_events";
    schema: undefined;
    columns: {
        id: import("drizzle-orm/pg-core").PgColumn<{
            name: "id";
            tableName: "memory_events";
            dataType: "string";
            columnType: "PgUUID";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: true;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        tenantId: import("drizzle-orm/pg-core").PgColumn<{
            name: "tenant_id";
            tableName: "memory_events";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        memoryId: import("drizzle-orm/pg-core").PgColumn<{
            name: "memory_id";
            tableName: "memory_events";
            dataType: "string";
            columnType: "PgUUID";
            data: string;
            driverParam: string;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        kind: import("drizzle-orm/pg-core").PgColumn<{
            name: "kind";
            tableName: "memory_events";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        at: import("drizzle-orm/pg-core").PgColumn<{
            name: "at";
            tableName: "memory_events";
            dataType: "date";
            columnType: "PgTimestamp";
            data: Date;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        seq: import("drizzle-orm/pg-core").PgColumn<{
            name: "seq";
            tableName: "memory_events";
            dataType: "number";
            columnType: "PgBigInt53";
            data: number;
            driverParam: string | number;
            notNull: true;
            hasDefault: true;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: "always";
            generated: undefined;
        }, {}, {}>;
        actor: import("drizzle-orm/pg-core").PgColumn<{
            name: "actor";
            tableName: "memory_events";
            dataType: "json";
            columnType: "PgJsonb";
            data: unknown;
            driverParam: unknown;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        digestSnapshot: import("drizzle-orm/pg-core").PgColumn<{
            name: "digest_snapshot";
            tableName: "memory_events";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        sizeBeforeBytes: import("drizzle-orm/pg-core").PgColumn<{
            name: "size_before_bytes";
            tableName: "memory_events";
            dataType: "number";
            columnType: "PgInteger";
            data: number;
            driverParam: string | number;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        meta: import("drizzle-orm/pg-core").PgColumn<{
            name: "meta";
            tableName: "memory_events";
            dataType: "json";
            columnType: "PgJsonb";
            data: unknown;
            driverParam: unknown;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
    };
    dialect: "pg";
}>;
export declare const recalls: import("drizzle-orm/pg-core").PgTableWithColumns<{
    name: "recalls";
    schema: undefined;
    columns: {
        id: import("drizzle-orm/pg-core").PgColumn<{
            name: "id";
            tableName: "recalls";
            dataType: "string";
            columnType: "PgUUID";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: true;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        tenantId: import("drizzle-orm/pg-core").PgColumn<{
            name: "tenant_id";
            tableName: "recalls";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        subjectId: import("drizzle-orm/pg-core").PgColumn<{
            name: "subject_id";
            tableName: "recalls";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        query: import("drizzle-orm/pg-core").PgColumn<{
            name: "query";
            tableName: "recalls";
            dataType: "json";
            columnType: "PgJsonb";
            data: unknown;
            driverParam: unknown;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        budget: import("drizzle-orm/pg-core").PgColumn<{
            name: "budget";
            tableName: "recalls";
            dataType: "json";
            columnType: "PgJsonb";
            data: unknown;
            driverParam: unknown;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        omitted: import("drizzle-orm/pg-core").PgColumn<{
            name: "omitted";
            tableName: "recalls";
            dataType: "json";
            columnType: "PgJsonb";
            data: unknown;
            driverParam: unknown;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        usage: import("drizzle-orm/pg-core").PgColumn<{
            name: "usage";
            tableName: "recalls";
            dataType: "json";
            columnType: "PgJsonb";
            data: unknown;
            driverParam: unknown;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        indexBand: import("drizzle-orm/pg-core").PgColumn<{
            name: "index_band";
            tableName: "recalls";
            dataType: "json";
            columnType: "PgJsonb";
            data: unknown;
            driverParam: unknown;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        explain: import("drizzle-orm/pg-core").PgColumn<{
            name: "explain";
            tableName: "recalls";
            dataType: "json";
            columnType: "PgJsonb";
            data: unknown;
            driverParam: unknown;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        returnedMemories: import("drizzle-orm/pg-core").PgColumn<{
            name: "returned_memories";
            tableName: "recalls";
            dataType: "json";
            columnType: "PgJsonb";
            data: unknown;
            driverParam: unknown;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        createdAt: import("drizzle-orm/pg-core").PgColumn<{
            name: "created_at";
            tableName: "recalls";
            dataType: "date";
            columnType: "PgTimestamp";
            data: Date;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
    };
    dialect: "pg";
}>;
export declare const recallUsages: import("drizzle-orm/pg-core").PgTableWithColumns<{
    name: "recall_usages";
    schema: undefined;
    columns: {
        tenantId: import("drizzle-orm/pg-core").PgColumn<{
            name: "tenant_id";
            tableName: "recall_usages";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        recallId: import("drizzle-orm/pg-core").PgColumn<{
            name: "recall_id";
            tableName: "recall_usages";
            dataType: "string";
            columnType: "PgUUID";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        memoryId: import("drizzle-orm/pg-core").PgColumn<{
            name: "memory_id";
            tableName: "recall_usages";
            dataType: "string";
            columnType: "PgUUID";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        usedAt: import("drizzle-orm/pg-core").PgColumn<{
            name: "used_at";
            tableName: "recall_usages";
            dataType: "date";
            columnType: "PgTimestamp";
            data: Date;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
    };
    dialect: "pg";
}>;
export declare const outbox: import("drizzle-orm/pg-core").PgTableWithColumns<{
    name: "outbox";
    schema: undefined;
    columns: {
        id: import("drizzle-orm/pg-core").PgColumn<{
            name: "id";
            tableName: "outbox";
            dataType: "string";
            columnType: "PgUUID";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: true;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        tenantId: import("drizzle-orm/pg-core").PgColumn<{
            name: "tenant_id";
            tableName: "outbox";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        kind: import("drizzle-orm/pg-core").PgColumn<{
            name: "kind";
            tableName: "outbox";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        payload: import("drizzle-orm/pg-core").PgColumn<{
            name: "payload";
            tableName: "outbox";
            dataType: "json";
            columnType: "PgJsonb";
            data: unknown;
            driverParam: unknown;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        availableAt: import("drizzle-orm/pg-core").PgColumn<{
            name: "available_at";
            tableName: "outbox";
            dataType: "date";
            columnType: "PgTimestamp";
            data: Date;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        claimedAt: import("drizzle-orm/pg-core").PgColumn<{
            name: "claimed_at";
            tableName: "outbox";
            dataType: "date";
            columnType: "PgTimestamp";
            data: Date;
            driverParam: string;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        claimedBy: import("drizzle-orm/pg-core").PgColumn<{
            name: "claimed_by";
            tableName: "outbox";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        attempts: import("drizzle-orm/pg-core").PgColumn<{
            name: "attempts";
            tableName: "outbox";
            dataType: "number";
            columnType: "PgInteger";
            data: number;
            driverParam: string | number;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        completedAt: import("drizzle-orm/pg-core").PgColumn<{
            name: "completed_at";
            tableName: "outbox";
            dataType: "date";
            columnType: "PgTimestamp";
            data: Date;
            driverParam: string;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        failedAt: import("drizzle-orm/pg-core").PgColumn<{
            name: "failed_at";
            tableName: "outbox";
            dataType: "date";
            columnType: "PgTimestamp";
            data: Date;
            driverParam: string;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        lastError: import("drizzle-orm/pg-core").PgColumn<{
            name: "last_error";
            tableName: "outbox";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        createdAt: import("drizzle-orm/pg-core").PgColumn<{
            name: "created_at";
            tableName: "outbox";
            dataType: "date";
            columnType: "PgTimestamp";
            data: Date;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
    };
    dialect: "pg";
}>;
export declare const tenantSettings: import("drizzle-orm/pg-core").PgTableWithColumns<{
    name: "tenant_settings";
    schema: undefined;
    columns: {
        tenantId: import("drizzle-orm/pg-core").PgColumn<{
            name: "tenant_id";
            tableName: "tenant_settings";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: true;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        defaultHalfLifeHours: import("drizzle-orm/pg-core").PgColumn<{
            name: "default_half_life_hours";
            tableName: "tenant_settings";
            dataType: "number";
            columnType: "PgReal";
            data: number;
            driverParam: string | number;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        eventRetentionDays: import("drizzle-orm/pg-core").PgColumn<{
            name: "event_retention_days";
            tableName: "tenant_settings";
            dataType: "number";
            columnType: "PgInteger";
            data: number;
            driverParam: string | number;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        taxonomyMode: import("drizzle-orm/pg-core").PgColumn<{
            name: "taxonomy_mode";
            tableName: "tenant_settings";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        decayClock: import("drizzle-orm/pg-core").PgColumn<{
            name: "decay_clock";
            tableName: "tenant_settings";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        defaultHalfLifeRecalls: import("drizzle-orm/pg-core").PgColumn<{
            name: "default_half_life_recalls";
            tableName: "tenant_settings";
            dataType: "number";
            columnType: "PgReal";
            data: number;
            driverParam: string | number;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        createdAt: import("drizzle-orm/pg-core").PgColumn<{
            name: "created_at";
            tableName: "tenant_settings";
            dataType: "date";
            columnType: "PgTimestamp";
            data: Date;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        updatedAt: import("drizzle-orm/pg-core").PgColumn<{
            name: "updated_at";
            tableName: "tenant_settings";
            dataType: "date";
            columnType: "PgTimestamp";
            data: Date;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
    };
    dialect: "pg";
}>;
export declare const tenantActivity: import("drizzle-orm/pg-core").PgTableWithColumns<{
    name: "tenant_activity";
    schema: undefined;
    columns: {
        tenantId: import("drizzle-orm/pg-core").PgColumn<{
            name: "tenant_id";
            tableName: "tenant_activity";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: true;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        activitySeq: import("drizzle-orm/pg-core").PgColumn<{
            name: "activity_seq";
            tableName: "tenant_activity";
            dataType: "number";
            columnType: "PgBigInt53";
            data: number;
            driverParam: string | number;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        updatedAt: import("drizzle-orm/pg-core").PgColumn<{
            name: "updated_at";
            tableName: "tenant_activity";
            dataType: "date";
            columnType: "PgTimestamp";
            data: Date;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
    };
    dialect: "pg";
}>;
export declare const labels: import("drizzle-orm/pg-core").PgTableWithColumns<{
    name: "labels";
    schema: undefined;
    columns: {
        id: import("drizzle-orm/pg-core").PgColumn<{
            name: "id";
            tableName: "labels";
            dataType: "string";
            columnType: "PgUUID";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: true;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        tenantId: import("drizzle-orm/pg-core").PgColumn<{
            name: "tenant_id";
            tableName: "labels";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        name: import("drizzle-orm/pg-core").PgColumn<{
            name: "name";
            tableName: "labels";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        status: import("drizzle-orm/pg-core").PgColumn<{
            name: "status";
            tableName: "labels";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        proposedCount: import("drizzle-orm/pg-core").PgColumn<{
            name: "proposed_count";
            tableName: "labels";
            dataType: "number";
            columnType: "PgInteger";
            data: number;
            driverParam: string | number;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        registeredAt: import("drizzle-orm/pg-core").PgColumn<{
            name: "registered_at";
            tableName: "labels";
            dataType: "date";
            columnType: "PgTimestamp";
            data: Date;
            driverParam: string;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        createdAt: import("drizzle-orm/pg-core").PgColumn<{
            name: "created_at";
            tableName: "labels";
            dataType: "date";
            columnType: "PgTimestamp";
            data: Date;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
    };
    dialect: "pg";
}>;
export declare const memoryLabels: import("drizzle-orm/pg-core").PgTableWithColumns<{
    name: "memory_labels";
    schema: undefined;
    columns: {
        tenantId: import("drizzle-orm/pg-core").PgColumn<{
            name: "tenant_id";
            tableName: "memory_labels";
            dataType: "string";
            columnType: "PgText";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [
                string,
                ...string[]
            ];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        memoryId: import("drizzle-orm/pg-core").PgColumn<{
            name: "memory_id";
            tableName: "memory_labels";
            dataType: "string";
            columnType: "PgUUID";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        labelId: import("drizzle-orm/pg-core").PgColumn<{
            name: "label_id";
            tableName: "memory_labels";
            dataType: "string";
            columnType: "PgUUID";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
    };
    dialect: "pg";
}>;

// ===== dist/tenant-settings-store.d.ts =====
import type { Ctx, DecayClock, EraseTenantResult, EraseTenantStoreOptions, EventRetention, EventRetentionSetting, TaxonomyMode, TenantSettingsStore } from "@mnemora/core";
import type { Db } from "./client.js";
export declare class PostgresTenantSettingsStore implements TenantSettingsStore {
    private readonly db;
    constructor(db: Db);
    getDefaultHalfLifeHours(ctx: Ctx): Promise<number>;
    getEventRetention(ctx: Ctx): Promise<EventRetention>;
    setEventRetention(ctx: Ctx, retention: EventRetentionSetting): Promise<void>;
    getDecayClock(ctx: Ctx): Promise<DecayClock>;
    setDecayClock(ctx: Ctx, clock: DecayClock): Promise<void>;
    setDefaultHalfLifeHours(ctx: Ctx, hours: number): Promise<void>;
    getDefaultHalfLifeRecalls(ctx: Ctx): Promise<number>;
    setDefaultHalfLifeRecalls(ctx: Ctx, recalls: number): Promise<void>;
    getActivitySeq(ctx: Ctx): Promise<number>;
    hasSubjectActivityCounters(ctx: Ctx): Promise<boolean>;
    getSubjectActivitySeqs(ctx: Ctx, subjectIds: string[]): Promise<Record<string, number>>;
    getTaxonomyMode(ctx: Ctx): Promise<TaxonomyMode>;
    setTaxonomyMode(ctx: Ctx, mode: TaxonomyMode): Promise<void>;
    eraseTenant(ctx: Ctx, opts: EraseTenantStoreOptions): Promise<EraseTenantResult>;
}

// ===== dist/trigram-lexical-store.d.ts =====
import type { SQL } from "drizzle-orm";
import type { Ctx, LexicalFilter, LexicalHit, LexicalStore } from "@mnemora/core";
import type { Db } from "./client.js";
export type TrigramLexicalUnavailableReason = "server_encoding_not_utf8" | "extension_unavailable" | "extension_create_denied" | "extension_create_failed" | "locale_no_japanese_trigrams" | "extension_not_visible";
export interface TrigramLexicalProbeOk {
    readonly ok: true;
}
export interface TrigramLexicalProbeUnavailable {
    readonly ok: false;
    readonly reason: TrigramLexicalUnavailableReason;
    readonly detail?: string;
}
export type TrigramLexicalProbeResult = TrigramLexicalProbeOk | TrigramLexicalProbeUnavailable;
export declare const TRIGRAM_LEXICAL_STORE_UNAVAILABLE_ERROR_PREFIX = "PostgresTrigramLexicalStore.create: pg_trgm \u3092\u65E5\u672C\u8A9E\u306E\u8A9E\u5F59\u7167\u5408\u306B\u4F7F\u3048\u308B\u72B6\u614B\u3067\u306F\u3042\u308A\u307E\u305B\u3093: ";
export declare class TrigramLexicalStoreUnavailableError extends Error {
    readonly reason: TrigramLexicalUnavailableReason;
    readonly detail: string | undefined;
    constructor(reason: TrigramLexicalUnavailableReason, detail?: string, options?: ErrorOptions);
}
export declare function probeTrigramLexicalSupport(db: Db): Promise<TrigramLexicalProbeResult>;
export declare const TRIGRAM_NOISE_STOPWORD_PATTERN: string;
export declare function ensureTrigramLexicalFunctions(db: Db): Promise<void>;
export declare function createOptionalTrigramIndex(db: Db): Promise<void>;
export declare function createOptionalTrigramIndexConcurrently(db: Db): Promise<void>;
export declare const DEFAULT_TRIGRAM_WORD_SIMILARITY_THRESHOLD = 0.3;
export declare function buildTrigramLexicalSearchSelect(query: string, opts: {
    limit: number;
    filter: LexicalFilter;
    threshold: number;
    ctxTenantId?: string | undefined;
}): SQL;
export declare class PostgresTrigramLexicalStore implements LexicalStore {
    private readonly db;
    private readonly threshold;
    private constructor();
    static create(db: Db, opts?: {
        threshold?: number | undefined;
    }): Promise<PostgresTrigramLexicalStore>;
    search(ctx: Ctx, query: string, opts: {
        limit: number;
        filter: LexicalFilter;
    }): Promise<LexicalHit[]>;
}

// ===== dist/vector-space.d.ts =====
import type { Pool } from "pg";
import type { EmbeddingSpaceId } from "@mnemora/core";
import { AdvisoryLockTimeoutError, AdvisoryLockUnavailableError } from "./advisory-lock.js";
import { type SchemaNamespaceOptions } from "./schema-namespace.js";
export declare const REGISTER_EMBEDDING_SPACE_LOCK_KEY = -4359922960011245935n;
export interface RegisterEmbeddingSpaceOptions extends SchemaNamespaceOptions {
    lockTimeoutMs?: number | undefined;
    lockKey?: bigint | undefined;
}
export declare function registerEmbeddingSpaceLockKeyFor(schema?: string): bigint;
export interface RegisterEmbeddingSpaceResult {
    lock: {
        waitedMs: number;
    };
}
export declare class RegisterEmbeddingSpaceLockTimeoutError extends AdvisoryLockTimeoutError {
    constructor(waitedMs: number, cause: unknown);
}
export declare class RegisterEmbeddingSpaceLockUnavailableError extends AdvisoryLockUnavailableError {
    constructor(cause: unknown);
}
export declare function registerEmbeddingSpace(pool: Pool, space: EmbeddingSpaceId, options?: RegisterEmbeddingSpaceOptions): Promise<RegisterEmbeddingSpaceResult>;

// ===== dist/vector-store.d.ts =====
import type { Ctx, EmbeddingSpaceId, EraseTenantResult, EraseTenantStoreOptions, MemoryId, VectorEntry, VectorFilter, VectorHit, VectorStore } from "@mnemora/core";
import type { Db } from "./client.js";
export interface PostgresVectorStoreOptions {
    searchManyConcurrency?: number;
}
export declare class PostgresVectorStore implements VectorStore {
    private readonly db;
    private readonly pgvectorCapabilityGate;
    private readonly statsPresenceGate;
    private readonly searchManyConcurrency;
    constructor(db: Db, options?: PostgresVectorStoreOptions);
    upsert(ctx: Ctx, space: EmbeddingSpaceId, memoryId: MemoryId, vector: number[]): Promise<void>;
    search(ctx: Ctx, space: EmbeddingSpaceId, query: number[], opts: {
        limit: number;
        filter: VectorFilter;
    }): Promise<VectorHit[]>;
    searchMany(ctx: Ctx, space: EmbeddingSpaceId, queries: {
        key: string;
        vector: number[];
    }[], opts: {
        limit: number;
        filter: VectorFilter;
    }): Promise<Map<string, VectorHit[]>>;
    delete(ctx: Ctx, space: EmbeddingSpaceId, memoryId: MemoryId): Promise<void>;
    deleteAcrossSpaces(ctx: Ctx, memoryIds: readonly MemoryId[]): Promise<void>;
    eraseTenant(ctx: Ctx, opts: EraseTenantStoreOptions): Promise<EraseTenantResult>;
    getVectors(ctx: Ctx, space: EmbeddingSpaceId, memoryIds: MemoryId[]): Promise<VectorEntry[]>;
}
