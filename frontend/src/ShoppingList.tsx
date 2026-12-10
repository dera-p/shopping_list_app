import React from 'react';
import { Item } from './types';
import ShoppingListItem from './ShoppingListItem';
import { sortItems } from './utils/sortItems';

interface ShoppingListProps {
  items: Item[];
  onToggleDone: (itemId: string, done: boolean) => void;
  onDeleteItem: (itemId: string) => void;
}

const ShoppingList: React.FC<ShoppingListProps> = ({ items, onToggleDone, onDeleteItem }) => {
  const sortedItems = sortItems(items);

  return (
    <ul className="space-y-3">
      {sortedItems.map(item => (
        <ShoppingListItem
          key={item.itemId}
          item={item}
          onToggleDone={onToggleDone}
          onDeleteItem={onDeleteItem}
        />
      ))}
    </ul>
  );
};

export default ShoppingList;
