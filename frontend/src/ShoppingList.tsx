import React from 'react';
import { Item, LibraryImage } from './types';
import ShoppingListItem from './ShoppingListItem';
import { sortItems } from './utils/sortItems';

interface ShoppingListProps {
  items: Item[];
  imagesById: Record<string, LibraryImage>;
  onToggleDone: (itemId: string, done: boolean) => void;
  onDeleteItem: (itemId: string) => void;
  onOpenImagePicker: (item: Item) => void;
  onOpenLightbox: (item: Item) => void;
}

const ShoppingList: React.FC<ShoppingListProps> = ({
  items,
  imagesById,
  onToggleDone,
  onDeleteItem,
  onOpenImagePicker,
  onOpenLightbox,
}) => {
  const sortedItems = sortItems(items);

  return (
    <ul className="space-y-3">
      {sortedItems.map((item) => (
        <ShoppingListItem
          key={item.itemId}
          item={item}
          attachedImage={item.imageId ? imagesById[item.imageId] : undefined}
          onToggleDone={onToggleDone}
          onDeleteItem={onDeleteItem}
          onOpenImagePicker={onOpenImagePicker}
          onOpenLightbox={onOpenLightbox}
        />
      ))}
    </ul>
  );
};

export default ShoppingList;
