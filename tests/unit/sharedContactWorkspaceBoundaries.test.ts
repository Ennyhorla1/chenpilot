import ContactService, {
  ContactCollisionError,
  ContactOwnershipError,
} from "../../src/Contacts/contact.service";
import { Contact } from "../../src/Contacts/contact.entity";
import AppDataSource from "../../src/config/Datasource";
import { ContactTool } from "../../src/Agents/tools/contact";
import { WalletTool } from "../../src/Agents/tools/wallet";
import { accountSecretStore } from "../../src/Auth/accountSecretStore";

jest.mock("../../src/config/Datasource");
jest.mock("../../src/config/logger");
jest.mock("../../src/config/config", () => ({ default: { node_url: "http://localhost" } }));
jest.mock("../../src/Auth/accountSecretStore", () => ({
  accountSecretStore: { getAccountByUserId: jest.fn() },
}));
jest.mock("../../src/utils/SecuritySensitiveFormatter", () => ({
  formatAmount: (value: unknown) => String(value),
  formatAddress: (value: unknown) => String(value),
  formatTransactionHash: (value: unknown) => String(value),
}));
jest.mock("starknet", () => ({
  RpcProvider: jest.fn().mockImplementation(() => ({})),
  Account: jest.fn(),
  Contract: jest.fn(),
  uint256: { bnToUint256: jest.fn((value: number) => ({ low: value, high: 0 })) },
}));

const mockExecute = jest.fn();

type FakeRepository = {
  rows: Contact[];
  find: jest.Mock;
  findOne: jest.Mock;
  delete: jest.Mock;
  create: jest.Mock;
  save: jest.Mock;
};

function matches(row: Record<string, unknown>, where: Record<string, unknown> = {}) {
  return Object.entries(where).every(([key, value]) => row[key] === value);
}

function makeRepository(initial: Partial<Contact>[] = []): FakeRepository {
  const rows = initial.map((contact, index) => ({
    id: `contact-${index + 1}`,
    ...contact,
  })) as Contact[];
  return {
    rows,
    find: jest.fn(({ where } = {}) => Promise.resolve(rows.filter((row) => matches(row, where)))),
    findOne: jest.fn(({ where } = {}) =>
      Promise.resolve(rows.find((row) => matches(row, where)) ?? null)
    ),
    delete: jest.fn((criteria: string | Record<string, unknown>) => {
      const where = typeof criteria === "string" ? { id: criteria } : criteria;
      const index = rows.findIndex((row) => matches(row, where));
      if (index >= 0) rows.splice(index, 1);
      return Promise.resolve({ affected: index >= 0 ? 1 : 0 });
    }),
    create: jest.fn((entity) => entity),
    save: jest.fn((entity) => {
      const saved = { id: `contact-${rows.length + 1}`, ...entity } as Contact;
      rows.push(saved);
      return Promise.resolve(saved);
    }),
  };
}

function useRepository(repo: FakeRepository) {
  (AppDataSource.getRepository as jest.Mock).mockReturnValue(repo);
}

const seedContacts: Partial<Contact>[] = [
  { id: "a-1", name: "alice", address: "0xAAA", tokenType: "STRK", userId: "workspace-a" },
  { id: "b-1", name: "alice", address: "0xBBB", tokenType: "STRK", userId: "workspace-b" },
  { id: "b-2", name: "bob", address: "0xCCC", tokenType: "STRK", userId: "workspace-b" },
];

describe("shared contact ownership and workspace visibility boundaries", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockExecute.mockResolvedValue({ transaction_hash: "0xtx" });
    const { Account } = jest.requireMock("starknet") as { Account: jest.Mock };
    Account.mockImplementation(() => ({
      execute: mockExecute,
      waitForTransaction: jest.fn().mockResolvedValue({}),
    }));
    (accountSecretStore.getAccountByUserId as jest.Mock).mockReturnValue({
      userId: "workspace-a",
      privateKey: "pk",
      publicKey: "pub",
      precalculatedAddress: "0xORIGIN",
      deployed: true,
    });
  });

  describe("ContactService", () => {
    it("scopes listing to the requesting workspace", async () => {
      const repo = makeRepository(seedContacts);
      useRepository(repo);
      const service = new ContactService();

      const contacts = await service.getAllContacts("workspace-a");

      expect(contacts.map((c) => c.id)).toEqual(["a-1"]);
      expect(repo.find).toHaveBeenCalledWith({ where: { userId: "workspace-a" } });
    });

    it("preserves unscoped system listing when no workspace is supplied", async () => {
      const repo = makeRepository(seedContacts);
      useRepository(repo);
      const service = new ContactService();

      expect((await service.getAllContacts()).map((c) => c.id)).toEqual([
        "a-1",
        "b-1",
        "b-2",
      ]);
      expect(repo.find).toHaveBeenCalledWith();
    });

    it("rejects an empty workspace owner on listing", async () => {
      const repo = makeRepository(seedContacts);
      useRepository(repo);
      const service = new ContactService();

      await expect(service.getAllContacts("")).rejects.toBeInstanceOf(
        ContactOwnershipError
      );
      expect(repo.find).not.toHaveBeenCalled();
    });

    it("scopes name lookups and resolution to the owning workspace", async () => {
      const repo = makeRepository(seedContacts);
      useRepository(repo);
      const service = new ContactService();

      expect(await service.getContactsByName("alice", "workspace-a")).toHaveLength(1);
      expect(repo.find).toHaveBeenLastCalledWith({
        where: { name: "alice", userId: "workspace-a" },
      });
      expect(await service.getContactByName("alice", "workspace-a")).toMatchObject({
        id: "a-1",
        address: "0xAAA",
      });
      expect(await service.getContactByName("bob", "workspace-a")).toBeNull();
      expect(await service.resolveRecipient("bob", "workspace-a")).toMatchObject({
        status: "not_found",
      });
    });

    it("does not allow selectedId from another workspace to bypass visibility", async () => {
      const repo = makeRepository(seedContacts);
      useRepository(repo);
      const service = new ContactService();

      expect(await service.getContactByName("alice", "workspace-a", "b-1")).toMatchObject({
        id: "a-1",
      });

      repo.rows.push({
        id: "a-2",
        name: "alice",
        address: "0xDDD",
        tokenType: "ETH",
        userId: "workspace-a",
      } as Contact);

      await expect(
        service.getContactByName("alice", "workspace-a", "b-1")
      ).rejects.toBeInstanceOf(ContactCollisionError);
      expect(await service.resolveRecipient("alice", "workspace-a", "b-1")).toMatchObject({
        status: "collision",
      });
      expect(
        (await service.resolveRecipient("alice", "workspace-a", "b-1")).candidates?.map(
          (c) => c.id
        )
      ).toEqual(["a-1", "a-2"]);
    });

    it("scopes collisions to contacts owned by the same workspace", async () => {
      const repo = makeRepository([
        ...seedContacts,
        { id: "a-2", name: "alice", address: "0xDDD", tokenType: "ETH", userId: "workspace-a" },
      ]);
      useRepository(repo);
      const service = new ContactService();

      const collision = await service.resolveRecipient("alice", "workspace-a");
      expect(collision.status).toBe("collision");
      expect(collision.candidates?.map((c) => c.id)).toEqual(["a-1", "a-2"]);
      expect(await service.getContactByName("alice", "workspace-a", "a-2")).toMatchObject({
        id: "a-2",
      });
    });

    it("deletes only contacts owned by the requesting workspace", async () => {
      const repo = makeRepository(seedContacts);
      useRepository(repo);
      const service = new ContactService();

      await service.deleteContact("b-1", "workspace-b");

      expect(repo.findOne).toHaveBeenCalledWith({
        where: { id: "b-1", userId: "workspace-b" },
      });
      expect(repo.delete).toHaveBeenCalledWith({ id: "b-1", userId: "workspace-b" });
      expect(repo.rows.map((c) => c.id)).toEqual(["a-1", "b-2"]);
    });

    it("rejects cross-workspace deletion without deleting the contact", async () => {
      const repo = makeRepository(seedContacts);
      useRepository(repo);
      const service = new ContactService();

      await expect(service.deleteContact("b-1", "workspace-a")).rejects.toMatchObject({
        name: "ContactOwnershipError",
        contactId: "b-1",
        workspaceId: "workspace-a",
      });
      expect(repo.delete).not.toHaveBeenCalled();
      expect(repo.rows.map((c) => c.id)).toEqual(["a-1", "b-1", "b-2"]);
    });

    it("rejects deletion when the contact does not exist in the workspace", async () => {
      const repo = makeRepository(seedContacts);
      useRepository(repo);
      const service = new ContactService();

      await expect(service.deleteContact("missing", "workspace-a")).rejects.toBeInstanceOf(
        ContactOwnershipError
      );
      expect(repo.delete).not.toHaveBeenCalled();
    });

    it("rejects creation without an owning workspace", async () => {
      const repo = makeRepository(seedContacts);
      useRepository(repo);
      const service = new ContactService();

      await expect(
        service.createContact({ name: "carol", address: "0xEEE", tokenType: "STRK" }, "")
      ).rejects.toBeInstanceOf(ContactOwnershipError);
      expect(repo.save).not.toHaveBeenCalled();
    });
  });

  describe("ContactTool", () => {
    it("lists only the requesting workspace's contacts", async () => {
      const repo = makeRepository(seedContacts);
      useRepository(repo);
      const tool = new ContactTool();

      const result = await tool.execute({ operation: "list" }, "workspace-b");

      expect(result.status).toBe("success");
      expect(result.data.contacts).toHaveLength(2);
      expect(result.data.contacts.map((c: Contact) => c.id)).toEqual(["b-1", "b-2"]);
      expect(repo.find).toHaveBeenCalledWith({ where: { userId: "workspace-b" } });
    });

    it("fails closed when listing without a workspace identity", async () => {
      const repo = makeRepository(seedContacts);
      useRepository(repo);
      const tool = new ContactTool();

      const result = await tool.execute({ operation: "list" }, "");

      expect(result.status).toBe("error");
      expect(result.error).toContain("workspace ''");
      expect(repo.find).not.toHaveBeenCalled();
    });

    it("deletes a contact owned by the requesting workspace", async () => {
      const repo = makeRepository(seedContacts);
      useRepository(repo);
      const tool = new ContactTool();

      const result = await tool.execute(
        { operation: "delete", payload: { id: "a-1" } },
        "workspace-a"
      );

      expect(result.status).toBe("success");
      expect(repo.rows.map((c) => c.id)).toEqual(["b-1", "b-2"]);
    });

    it("refuses to delete a contact belonging to another workspace", async () => {
      const repo = makeRepository(seedContacts);
      useRepository(repo);
      const tool = new ContactTool();

      const result = await tool.execute(
        { operation: "delete", payload: { id: "b-1" } },
        "workspace-a"
      );

      expect(result.status).toBe("error");
      expect(result.error).toContain("Contact 'b-1' is not visible or modifiable from workspace 'workspace-a'");
      expect(repo.delete).not.toHaveBeenCalled();
    });
  });

  describe("WalletTool recipient resolution", () => {
    it("resolves a contact name only within the sender's workspace", async () => {
      const repo = makeRepository(seedContacts);
      useRepository(repo);
      const tool = new WalletTool();

      const result = await tool.execute(
        { operation: "transfer", to: "alice", amount: 1, token: "STRK" },
        "workspace-a"
      );

      expect(result.status).toBe("success");
      expect(repo.find).toHaveBeenCalledWith({
        where: { name: "alice", userId: "workspace-a" },
      });
      expect(mockExecute).toHaveBeenCalledWith(
        expect.objectContaining({ calldata: ["0xAAA", 1e18, 0] })
      );
    });

    it("does not resolve a contact name owned by another workspace", async () => {
      const repo = makeRepository(seedContacts);
      useRepository(repo);
      const tool = new WalletTool();

      const result = await tool.execute(
        { operation: "transfer", to: "bob", amount: 1, token: "STRK" },
        "workspace-a"
      );

      expect(result.status).toBe("success");
      expect(repo.find).toHaveBeenCalledWith({
        where: { name: "bob", userId: "workspace-a" },
      });
      expect(mockExecute).toHaveBeenCalledWith(
        expect.objectContaining({ calldata: ["bob", 1e18, 0] })
      );
      expect(mockExecute.mock.calls[0][0].calldata[0]).not.toBe("0xCCC");
    });
  });
});
