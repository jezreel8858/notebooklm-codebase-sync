/** Pipeline and workflow share the same SQLite transaction boundary. */
export const LOCAL_CATALOG_SCHEMA = `
CREATE TABLE local_generations (
    id TEXT PRIMARY KEY,
    territory TEXT NOT NULL,
    generation TEXT NOT NULL,
    manifest_identity TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('indexing','ready','retired')),
    block_count INTEGER NOT NULL DEFAULT 0,
    filtered INTEGER NOT NULL DEFAULT 0 CHECK(filtered IN (0,1))
) STRICT;
CREATE INDEX local_territory ON local_generations(territory,generation);
CREATE TABLE local_artifacts (
    project TEXT NOT NULL REFERENCES local_generations(id),
    artifact TEXT NOT NULL,
    filename TEXT NOT NULL,
    digest TEXT NOT NULL,
    identity TEXT NOT NULL,
    PRIMARY KEY(project,artifact)
) STRICT;
CREATE TABLE local_blocks (
    ref TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    artifact TEXT NOT NULL,
    metadata TEXT NOT NULL,
    FOREIGN KEY(project,artifact) REFERENCES local_artifacts(project,artifact)
) STRICT;
CREATE INDEX local_blocks_project ON local_blocks(project,ref);
CREATE TABLE local_catalogs (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    environment TEXT NOT NULL,
    partial INTEGER NOT NULL,
    body TEXT NOT NULL
) STRICT;
CREATE TABLE local_members (
    catalog TEXT NOT NULL REFERENCES local_catalogs(id),
    project TEXT NOT NULL REFERENCES local_generations(id),
    PRIMARY KEY(catalog,project)
) STRICT;
CREATE TABLE local_pins (
    workflow TEXT NOT NULL REFERENCES investigations(id),
    catalog TEXT NOT NULL,
    project TEXT NOT NULL,
    PRIMARY KEY(workflow,project),
    FOREIGN KEY(catalog,project) REFERENCES local_members(catalog,project)
) STRICT;
CREATE INDEX local_pins_project ON local_pins(project);
`;
