import api from "@/modules/core/api/client";

export interface Customer {
  id: string;
  documento: string;
  name: string;
  email: string;
  phone: string;
  direccion: string;
  retencion?: string; // "0" | "75" | "100"
  tipo_documento?: string; // "V" | "J" | "E"
}

// Quita cualquier prefijo alfabético (V, J, E) del documento
const cleanDocument = (doc: string) => {
  return doc.replace(/^[A-Za-z]+/, "").trim();
};

// Convierte la retención de string a número o null para la API
const toApiRetencion = (val?: string): number | null => {
  if (!val || val === "0") return null;
  return parseInt(val, 10); // 75 o 100
};

const tipoDocFromDoc = (doc: string) =>
  (doc.match(/^[A-Za-z]+/)?.[0]?.toUpperCase()) || "V";

/**
 * Un documento es RIF cuando es jurídico (J) o cuando trae 9 dígitos: el RIF de
 * una persona natural es la letra + 8 dígitos + el dígito verificador, mientras
 * que la cédula tiene 7 u 8.
 */
export const esRif = (tipoDocumento: string | undefined, documento: string): boolean => {
  const tipo = (tipoDocumento || "").trim().toUpperCase();
  // J (jurídico) y G (gobierno) son RIF por definición, tengan los dígitos que tengan.
  if (tipo === "J" || tipo === "G") return true;
  return cleanDocument(documento || "").replace(/\D/g, "").length === 9;
};

export const customerService = {
  async searchByDocument(documento: string): Promise<Customer | null> {
    try {
      const { data } = await api.post(
        `/admin/User/searchuser/${documento.toUpperCase()}`,
        {}
      );
      if (!data) return null;
      return {
        id: data.id || data.documento || documento,
        documento: data.documento || data.id || documento,
        name: data.name || "",
        email: data.email || "",
        phone: data.phone || "",
        direccion: data.direccion || "",
        retencion: data.retencion != null ? String(data.retencion) : "0",
        tipo_documento: tipoDocFromDoc(documento),
      };
    } catch {
      return null;
    }
  },

  async create(customer: Omit<Customer, "id">): Promise<Customer | null> {
    try {
      const docLimpio = cleanDocument(customer.documento);
      const tipoDocumento = tipoDocFromDoc(customer.documento);
      const { data } = await api.post("/admin/User/createuser", {
        id: docLimpio,
        tipo_documento: tipoDocumento,
        documento: docLimpio,
        name: customer.name,
        email: customer.email,
        phone: customer.phone,
        direccion: customer.direccion,
        retencion: toApiRetencion(customer.retencion),
      });
      return {
        id: data.id || customer.documento,
        documento: customer.documento,
        name: customer.name,
        email: customer.email,
        phone: customer.phone,
        direccion: customer.direccion,
        retencion: customer.retencion || "0",
        tipo_documento: tipoDocumento,
      };
    } catch {
      return null;
    }
  },

  async updateName(documento: string, newName: string): Promise<boolean> {
    try {
      await api.put(
        "/admin/User/update_name",
        {},
        { params: { documento, new_name: newName } }
      );
      return true;
    } catch {
      return false;
    }
  },

  /** Corrige el teléfono de un cliente registrado. Mismo contrato que `updateName`. */
  async updatePhone(documento: string, newPhone: string): Promise<boolean> {
    try {
      await api.put(
        "/admin/User/update_phone",
        {},
        { params: { documento, new_phone: newPhone } }
      );
      return true;
    } catch {
      return false;
    }
  },

  /** Corrige el email de un cliente registrado. Mismo contrato que `updateName`. */
  async updateEmail(documento: string, newEmail: string): Promise<boolean> {
    try {
      await api.put(
        "/admin/User/update_email",
        {},
        { params: { documento, new_email: newEmail } }
      );
      return true;
    } catch {
      return false;
    }
  },

  /** Corrige la dirección de un cliente registrado. Mismo contrato que `updateName`. */
  async updateDireccion(documento: string, newDireccion: string): Promise<boolean> {
    try {
      await api.put(
        "/admin/User/update_direccion",
        {},
        { params: { documento, new_direccion: newDireccion } }
      );
      return true;
    } catch {
      return false;
    }
  },
};