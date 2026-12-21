import type { Query, Row, Filter } from "@bay-zero/contracts";
export function table<T extends { id: string }>(name: string) {
  return {
    select(where?: Filter): Query {
      return { table: name, action: "select", ...(where && { where }) };
    },
    insert(values: T): Query {
      return { table: name, action: "insert", values: values as Row };
    },
    update(where: Filter, values: Partial<Omit<T, "id">>): Query {
      return { table: name, action: "update", where, values: values as Row };
    },
    delete(where: Filter): Query {
      return { table: name, action: "delete", where };
    },
    eq<K extends keyof T & string>(column: K, value: T[K]): Filter {
      return { column, op: "=", value: value as Row[string] };
    },
  };
}
