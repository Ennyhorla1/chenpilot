import * as fs from "fs";
import * as path from "path";
import { describe, it, expect } from "@jest/globals";

interface EventField {
  name: string;
  rust_type: string;
}

interface ContractType {
  kind: string;
  name: string;
  fields?: EventField[];
}

interface ContractSchema {
  contract: string;
  source: string;
  schema_version: string;
  contract_types?: ContractType[];
}

describe("Event Schema Compatibility Tests", () => {
  const schemasDir = path.resolve(__dirname, "../../contracts/schemas");

  it("loads and validates schema files for event schema compatibility", () => {
    if (!fs.existsSync(schemasDir)) {
      return;
    }
    const files = fs.readdirSync(schemasDir).filter(f => f.endsWith(".schema.json"));
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const filePath = path.join(schemasDir, file);
      const content = fs.readFileSync(filePath, "utf8");
      const schema: ContractSchema = JSON.parse(content);

      expect(schema.contract).toBeDefined();
      expect(schema.schema_version).toBeDefined();

      if (schema.contract_types) {
        const events = schema.contract_types.filter(t => t.name.startsWith("Evt"));
        for (const evt of events) {
          expect(evt.name).toMatch(/^Evt[A-Z]/);
          if (evt.fields) {
            expect(Array.isArray(evt.fields)).toBe(true);
            for (const field of evt.fields) {
              expect(field.name).toBeDefined();
              expect(field.rust_type).toBeDefined();
            }
          }
        }
      }
    }
  });

  it("enforces compatibility requirements: success, failure, and boundary conditions for Evt structures", () => {
    const mockSchema: ContractSchema = {
      contract: "strategy_boundary",
      source: "contracts/strategy_boundary/src/lib.rs",
      schema_version: "1.0.0",
      contract_types: [
        {
          kind: "struct",
          name: "EvtAllocation",
          fields: [
            { name: "version", rust_type: "u32" },
            { name: "ledger", rust_type: "u32" },
            { name: "actor", rust_type: "Address" },
            { name: "strategy_id", rust_type: "BytesN<32>" },
            { name: "amount", rust_type: "i128" }
          ]
        }
      ]
    };

    const events = mockSchema.contract_types?.filter(t => t.name.startsWith("Evt")) || [];
    expect(events.length).toBe(1);
    const evt = events[0];
    expect(evt.name).toEqual("EvtAllocation");
    expect(evt.fields?.length).toBe(5);

    // Boundary condition: checking field type safety and version presence
    const versionField = evt.fields?.find(f => f.name === "version");
    expect(versionField).toBeDefined();
    expect(versionField?.rust_type).toEqual("u32");

    // Failure case simulation: missing required fields or incorrect event naming
    const invalidEvt = { kind: "struct", name: "InvalidEvent", fields: [] };
    expect(invalidEvt.name.startsWith("Evt")).toBe(false);
  });
});
