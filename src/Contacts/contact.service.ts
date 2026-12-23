import { injectable } from "tsyringe";
import { Repository } from "typeorm";
import { Contact } from "./contact.entity";
import AppDataSource from "../config/Datasource";
import {
  canonicalChainIdentity,
  DuplicateRecipientError,
} from "./chainIdentity";

@injectable()
export default class ContactService {
  private contactRepository: Repository<Contact>;

  constructor() {
    this.contactRepository = AppDataSource.getRepository(Contact);
  }

  private assertWorkspace(userId: string): void {
    if (!userId) {
      throw new ContactOwnershipError("*", userId);
    }
  }

  async createContact(
    payload: { name: string; address: string; tokenType: string },
    userId: string
  ): Promise<Contact> {
    this.assertWorkspace(userId);
    // tokenType is the chain/asset discriminator on Contact; the canonical
    // (chain, address) pair identifies a recipient independent of input case.
    const identity = canonicalChainIdentity(payload.tokenType, payload.address);
    const candidates = await this.contactRepository.find({
      where: { userId },
    });
    const duplicate = candidates.find(
      (contact) =>
        canonicalChainIdentity(contact.tokenType, contact.address) === identity
    );
    if (duplicate) {
      throw new DuplicateRecipientError(identity, duplicate.id);
    }

    const contact = this.contactRepository.create({
      ...payload,
      userId,
    });
    return this.contactRepository.save(contact);
  }

  async deleteContact(id: string, userId?: string): Promise<void> {
    if (userId === undefined) {
      await this.contactRepository.delete(id);
      return;
    }
    this.assertWorkspace(userId);
    const owned = await this.contactRepository.findOne({
      where: { id, userId },
    });
    if (!owned) {
      throw new ContactOwnershipError(id, userId);
    }
    await this.contactRepository.delete({ id, userId });
  }

  async getAllContacts(userId?: string): Promise<Contact[]> {
    if (userId === undefined) {
      return this.contactRepository.find();
    }
    this.assertWorkspace(userId);
    return this.contactRepository.find({ where: { userId } });
  }

  async getContactsByName(name: string, userId: string): Promise<Contact[]> {
    this.assertWorkspace(userId);
    return this.contactRepository.find({ where: { name, userId } });
  }

  async getContactByName(
    name: string,
    userId: string,
    selectedId?: string
  ): Promise<Contact | null> {
    const contacts = await this.getContactsByName(name, userId);
    if (contacts.length === 0) {
      return null;
    }
    if (contacts.length === 1) {
      return contacts[0];
    }
    if (selectedId) {
      const selected = contacts.find((c) => c.id === selectedId);
      if (selected) return selected;
    }
    throw new ContactCollisionError(name, contacts);
  }

  async resolveRecipient(
    name: string,
    userId: string,
    selectedId?: string
  ): Promise<ContactResolutionResult> {
    const candidates = await this.getContactsByName(name, userId);
    if (candidates.length === 0) {
      return {
        status: "not_found",
        message: `No contact found with name "${name}"`,
      };
    }
    if (candidates.length === 1) {
      return {
        status: "resolved",
        contact: candidates[0],
      };
    }
    if (selectedId) {
      const selected = candidates.find((c) => c.id === selectedId);
      if (selected) {
        return {
          status: "resolved",
          contact: selected,
        };
      }
    }
    return {
      status: "collision",
      candidates,
      message: `Multiple contacts found for "${name}". Explicit recipient selection required.`,
    };
  }
}

export interface ContactResolutionResult {
  status: "resolved" | "not_found" | "collision";
  contact?: Contact;
  candidates?: Contact[];
  message?: string;
}

export class ContactCollisionError extends Error {
  public candidates: Contact[];

  constructor(name: string, candidates: Contact[]) {
    super(
      `Multiple contacts found with name "${name}". Explicit recipient selection required.`
    );
    this.name = "ContactCollisionError";
    this.candidates = candidates;
  }
}

export class ContactOwnershipError extends Error {
  public contactId: string;
  public workspaceId: string;

  constructor(contactId: string, workspaceId: string) {
    super(
      `Contact '${contactId}' is not visible or modifiable from workspace '${workspaceId}'`
    );
    this.name = "ContactOwnershipError";
    this.contactId = contactId;
    this.workspaceId = workspaceId;
  }
}

