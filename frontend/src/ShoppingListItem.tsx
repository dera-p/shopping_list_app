import React from 'react';
import { Item, LibraryImage } from './types';

interface ShoppingListItemProps {
  item: Item;
  attachedImage?: LibraryImage;
  onToggleDone: (itemId: string, done: boolean) => void;
  onDeleteItem: (itemId: string) => void;
  onOpenImagePicker: (item: Item) => void;
  onOpenLightbox: (item: Item) => void;
}

const ShoppingListItem: React.FC<ShoppingListItemProps> = ({
  item,
  attachedImage,
  onToggleDone,
  onDeleteItem,
  onOpenImagePicker,
  onOpenLightbox,
}) => {
  return (
    <li
      className={`group flex items-center justify-between gap-2 p-4 mb-3 bg-white rounded-xl border transition-all duration-200 ${
        item.done
          ? 'border-slate-100 bg-slate-50'
          : 'border-slate-200 shadow-sm hover:shadow-md hover:border-indigo-200'
      }`}
    >
      <div
        className="flex items-center gap-3.5 flex-grow min-w-0 cursor-pointer"
        onClick={() => onToggleDone(item.itemId, !item.done)}
      >
        <div
          className={`flex-shrink-0 w-6 h-6 rounded-full border-2 flex items-center justify-center transition-colors duration-200 ${
            item.done
              ? 'bg-indigo-500 border-indigo-500'
              : 'border-slate-300 group-hover:border-indigo-400'
          }`}
        >
          {item.done && (
            <svg className="w-4 h-4 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M5 13l4 4L19 7" />
            </svg>
          )}
        </div>
        <span
          className={`text-lg break-words transition-all duration-200 ${
            item.done ? 'text-slate-400 line-through' : 'text-slate-700 font-medium'
          }`}
        >
          {item.text}
        </span>
      </div>

      <div className="flex items-center gap-1.5 flex-shrink-0">
        {item.imageId ? (
          attachedImage ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenLightbox(item);
              }}
              aria-label={`${item.text}の添付画像を拡大表示`}
              className="w-11 h-11 rounded-lg overflow-hidden border border-slate-200 hover:border-indigo-400 bg-slate-100 transition-colors cursor-pointer flex-shrink-0"
            >
              <img
                src={attachedImage.url}
                alt={item.text}
                loading="lazy"
                className="w-full h-full object-cover"
              />
            </button>
          ) : (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenLightbox(item);
              }}
              aria-label={`${item.text}の添付画像を確認`}
              title="画像を確認・変更"
              className="w-9 h-9 rounded-lg border border-dashed border-slate-300 text-slate-400 hover:text-indigo-600 hover:border-indigo-300 flex items-center justify-center transition-colors cursor-pointer"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z"
                />
              </svg>
            </button>
          )
        ) : (
          !item.done && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenImagePicker(item);
              }}
              aria-label={`${item.text}に画像を添付`}
              title="画像を添付"
              className="p-2 text-slate-300 hover:text-indigo-600 hover:bg-indigo-50 rounded-lg transition-colors duration-200 cursor-pointer"
            >
              <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M3 9a2 2 0 012-2h.93a2 2 0 001.664-.89l.812-1.22A2 2 0 0110.07 4h3.86a2 2 0 011.664.89l.812 1.22A2 2 0 0018.07 7H19a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V9z"
                />
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M15 13a3 3 0 11-6 0 3 3 0 016 0z"
                />
              </svg>
            </button>
          )
        )}

        {item.done && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onDeleteItem(item.itemId);
            }}
            className="p-2 text-slate-400 hover:text-red-500 hover:bg-red-50 rounded-lg transition-colors duration-200 cursor-pointer"
            aria-label="削除"
          >
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
              />
            </svg>
          </button>
        )}
      </div>
    </li>
  );
};

export default ShoppingListItem;
