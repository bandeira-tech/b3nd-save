import { type AppModel, fromJsonBytes, jsonBytes } from "../model.ts";
import { pad } from "../../fixture.ts";

export const contacts: AppModel = {
  name: "contacts",
  text: ["name", "phone", "email"],
  sizes: { tenant: 300, member: 30, team: 50 },
  make: (w) => {
    const first = w.person();
    const last = w.person();
    return {
      name: `${first} ${last}`,
      phone: `+1 555 ${pad(w.int(0, 999), 3)} ${pad(w.int(0, 9999), 4)}`,
      email: `${first}.${last}@example.com`.toLowerCase(),
    };
  },
  edit: (w, was) => ({
    ...was,
    phone: `+1 555 ${pad(w.int(0, 999), 3)} ${pad(w.int(0, 9999), 4)}`,
  }),
  encode: jsonBytes,
  decode: fromJsonBytes,
};
