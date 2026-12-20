export interface Item {
  itemId: string;
  text: string;
  done: boolean;
  imageId?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface LibraryImage {
  imageId: string;
  label: string;
  contentType: string;
  createdAt: string;
  expiresAt: number;
  url: string;
}

export interface Sheet {
  id: string;
  name: string;
  isDefault: boolean;
  createdAt?: string;
  updatedAt?: string;
}
