export interface Item {
  itemId: string;
  text: string;
  done: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface Sheet {
  id: string;
  name: string;
  isDefault: boolean;
  createdAt?: string;
  updatedAt?: string;
}
