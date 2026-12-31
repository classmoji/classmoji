import { useState, useCallback, useEffect, useMemo } from 'react';
import { Input, InputNumber, Space, Tooltip } from 'antd';
import PropertySection, { PropertyLabel } from '../PropertySection';
import { useElementSelection } from '../ElementSelectionContext';
import TextProperties from './TextProperties';
import ImageProperties from './ImageProperties';
import CodeBlockProperties from './CodeBlockProperties';
import IframeProperties from './IframeProperties';
import VideoProperties from './VideoProperties';
import HtmlBlockProperties from './HtmlBlockProperties';
import SvgProperties from './SvgProperties';
import CodeExerciseProperties from './CodeExerciseProperties';
import { CODE_EXERCISE_BLOCK } from '../../../utils/codeExerciseBlocks';
import { applyUserClasses, parseClassInput, userClassesOf } from '../../../utils/blockClasses';

/**
 * BlockProperties - Property editor for sl-block elements
 *
 * Allows configuring:
 * - Position (X, Y in slide coordinates)
 * - Size (Width, Height)
 * - Z-Index (layer order with visual controls)
 * - Content-specific properties based on block type
 */

export default function BlockProperties({ element }: { element: HTMLElement }) {
  const { onContentChange, editCodeExercise } = useElementSelection();

  // State for position and size
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const [size, setSize] = useState({ width: 100, height: 100 });
  const [zIndex, setZIndex] = useState(0);
  const [classText, setClassText] = useState('');
  const [ignoredClasses, setIgnoredClasses] = useState<string[]>([]);

  // Themes style a block through classes on its content element.
  const classTarget = useMemo(() => element?.querySelector('.sl-block-content') ?? null, [element]);

  // Parse pixel value from style string
  const parsePixels = useCallback((value: string | number | null | undefined) => {
    if (!value) return 0;
    return parseInt(String(value), 10) || 0;
  }, []);

  // Sync state from element
  useEffect(() => {
    if (element) {
      const rect = element.getBoundingClientRect();
      const scale = window.Reveal?.getScale() || 1;

      setPosition({
        left: parsePixels(element.style.left),
        top: parsePixels(element.style.top),
      });
      setSize({
        width: parsePixels(element.style.width) || Math.round(rect.width / scale),
        height: parsePixels(element.style.height) || Math.round(rect.height / scale),
      });
      setZIndex(parsePixels(element.style.zIndex));
    }
  }, [element, parsePixels]);

  useEffect(() => {
    setClassText(classTarget ? userClassesOf(classTarget).join(' ') : '');
    setIgnoredClasses([]);
  }, [classTarget]);

  // Applied when the field is left or Enter is pressed, not on every keystroke:
  // a half-typed name would otherwise be set on the block as a class.
  const handleClassesCommit = useCallback(() => {
    if (!classTarget) return;
    const { classes, invalid } = parseClassInput(classText);
    if (applyUserClasses(classTarget, classes)) onContentChange?.();
    setClassText(classes.join(' '));
    setIgnoredClasses(invalid);
  }, [classTarget, classText, onContentChange]);

  // Update position
  const handlePositionChange = useCallback(
    (prop: 'left' | 'top', value: number | null) => {
      if (!element || value === null) return;
      const newValue = Math.round(value);
      element.style[prop] = `${newValue}px`;
      setPosition(prev => ({ ...prev, [prop]: newValue }));
      onContentChange?.();
    },
    [element, onContentChange]
  );

  // Update size
  const handleSizeChange = useCallback(
    (prop: 'width' | 'height', value: number | null) => {
      if (!element || value === null) return;
      const newValue = Math.max(10, Math.round(value));
      element.style[prop] = `${newValue}px`;
      setSize(prev => ({ ...prev, [prop]: newValue }));
      onContentChange?.();
    },
    [element, onContentChange]
  );

  // Get max z-index from all blocks in the current section
  const getMaxZIndex = useCallback(() => {
    if (!element) return 0;
    const section = element.closest('section');
    if (!section) return 0;

    const blocks = section.querySelectorAll('.sl-block');
    let max = 0;
    blocks.forEach(block => {
      const z = parseInt((block as HTMLElement).style.zIndex || '0', 10);
      if (z > max) max = z;
    });
    return max;
  }, [element]);

  // Z-index controls
  const handleBringForward = useCallback(() => {
    if (!element) return;
    const newZ = zIndex + 1;
    element.style.zIndex = String(newZ);
    setZIndex(newZ);
    onContentChange?.();
  }, [element, zIndex, onContentChange]);

  const handleSendBackward = useCallback(() => {
    if (!element) return;
    const newZ = Math.max(0, zIndex - 1);
    element.style.zIndex = String(newZ);
    setZIndex(newZ);
    onContentChange?.();
  }, [element, zIndex, onContentChange]);

  const handleBringToFront = useCallback(() => {
    if (!element) return;
    const maxZ = getMaxZIndex();
    const newZ = maxZ + 1;
    element.style.zIndex = String(newZ);
    setZIndex(newZ);
    onContentChange?.();
  }, [element, getMaxZIndex, onContentChange]);

  const handleSendToBack = useCallback(() => {
    if (!element) return;
    const section = element.closest('section');
    if (!section) return;

    // Shift all other blocks up by 1
    const blocks = section.querySelectorAll('.sl-block');
    blocks.forEach(block => {
      if (block !== element) {
        const currentZ = parseInt((block as HTMLElement).style.zIndex || '0', 10);
        (block as HTMLElement).style.zIndex = String(currentZ + 1);
      }
    });

    // Set this block to 0
    element.style.zIndex = '0';
    setZIndex(0);
    onContentChange?.();
  }, [element, onContentChange]);

  // Get block type for display
  const getBlockType = useCallback(() => {
    if (!element) return 'Block';
    const type = element.dataset.blockType || 'unknown';
    if (type === 'html' || type === 'svg') return type.toUpperCase();
    if (type === CODE_EXERCISE_BLOCK) return 'Code Exercise';
    return type.charAt(0).toUpperCase() + type.slice(1);
  }, [element]);

  // Get the content element inside the block based on type
  const contentElement = useMemo(() => {
    if (!element) return null;
    const blockType = element.dataset.blockType;
    const content = element.querySelector('.sl-block-content');
    if (!content) return null;

    switch (blockType) {
      case 'image':
        return content.querySelector('img');
      case 'code':
        return content.querySelector('pre');
      case 'iframe':
        return content.querySelector('iframe');
      case 'video':
        return content.querySelector('video');
      case 'text':
      default:
        // For text blocks, return the first text element or the content itself
        return content.querySelector('h1, h2, h3, h4, h5, h6, p, ul, ol') || content;
    }
  }, [element]);

  if (!element) {
    return null;
  }

  let contentEditor: React.ReactNode = null;
  const blockType = element.dataset.blockType;
  if (blockType === 'image' && contentElement instanceof HTMLImageElement) {
    contentEditor = <ImageProperties element={contentElement} />;
  } else if (blockType === 'code' && contentElement instanceof HTMLElement) {
    contentEditor = <CodeBlockProperties element={contentElement} />;
  } else if (blockType === 'iframe' && contentElement instanceof HTMLIFrameElement) {
    contentEditor = <IframeProperties element={contentElement} />;
  } else if (blockType === 'video' && contentElement instanceof HTMLVideoElement) {
    contentEditor = <VideoProperties element={contentElement} />;
  } else if (blockType === 'text' && contentElement instanceof HTMLElement) {
    contentEditor = <TextProperties element={contentElement} />;
  } else if (blockType === 'html') {
    contentEditor = <HtmlBlockProperties block={element} />;
  } else if (blockType === 'svg') {
    contentEditor = <SvgProperties block={element} />;
  } else if (blockType === CODE_EXERCISE_BLOCK && editCodeExercise) {
    contentEditor = <CodeExerciseProperties block={element} />;
  }
  const isSourceBlock =
    blockType === 'html' ||
    blockType === 'svg' ||
    (blockType === CODE_EXERCISE_BLOCK && !editCodeExercise);

  return (
    <div className="space-y-4">
      <PropertySection title={`${getBlockType()} Block`}>
        {/* Position */}
        <div>
          <PropertyLabel>Position</PropertyLabel>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <span className="text-xs text-gray-400 block mb-1">X</span>
              <Space.Compact block size="small">
                <InputNumber
                  value={position.left}
                  onChange={v => handlePositionChange('left', v)}
                  size="small"
                  style={{ width: '100%', minWidth: 0 }}
                />
                <Space.Addon>px</Space.Addon>
              </Space.Compact>
            </div>
            <div>
              <span className="text-xs text-gray-400 block mb-1">Y</span>
              <Space.Compact block size="small">
                <InputNumber
                  value={position.top}
                  onChange={v => handlePositionChange('top', v)}
                  size="small"
                  style={{ width: '100%', minWidth: 0 }}
                />
                <Space.Addon>px</Space.Addon>
              </Space.Compact>
            </div>
          </div>
        </div>

        {/* Size */}
        <div>
          <PropertyLabel>Size</PropertyLabel>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <span className="text-xs text-gray-400 block mb-1">W</span>
              <Space.Compact block size="small">
                <InputNumber
                  value={size.width}
                  onChange={v => handleSizeChange('width', v)}
                  size="small"
                  min={10}
                  style={{ width: '100%', minWidth: 0 }}
                />
                <Space.Addon>px</Space.Addon>
              </Space.Compact>
            </div>
            <div>
              <span className="text-xs text-gray-400 block mb-1">H</span>
              <Space.Compact block size="small">
                <InputNumber
                  value={size.height}
                  onChange={v => handleSizeChange('height', v)}
                  size="small"
                  min={10}
                  style={{ width: '100%', minWidth: 0 }}
                />
                <Space.Addon>px</Space.Addon>
              </Space.Compact>
            </div>
          </div>
        </div>
      </PropertySection>

      {classTarget && (
        <PropertySection title="Classes">
          <div>
            <Input
              value={classText}
              onChange={event => setClassText(event.target.value)}
              onBlur={handleClassesCommit}
              onPressEnter={handleClassesCommit}
              size="small"
              placeholder="plain card"
              aria-label="CSS classes"
            />
            <p className="text-xs text-gray-400 mt-1">
              Classes your theme styles this block with. Separate them with spaces.
            </p>
            {ignoredClasses.length > 0 && (
              <p className="text-xs text-red-500 mt-1">
                Not valid class names, left out: {ignoredClasses.join(', ')}
              </p>
            )}
          </div>
        </PropertySection>
      )}

      <PropertySection title="Layer Order">
        <div className="flex items-center justify-between gap-1">
          <Tooltip title="Send to Back (Cmd+Shift+[)">
            <button
              onClick={handleSendToBack}
              className="flex-1 px-2 py-1.5 text-sm bg-gray-100 dark:bg-gray-700 hover:bg-gray-200 dark:hover:bg-gray-600 rounded-sm transition-colors"
            >
              ⇊
            </button>
          </Tooltip>
          <Tooltip title="Send Backward (Cmd+[)">
            <button
              onClick={handleSendBackward}
              className="flex-1 px-2 py-1.5 text-sm bg-gray-100 dark:bg-gray-700 hover:bg-gray-200 dark:hover:bg-gray-600 rounded-sm transition-colors"
            >
              ↓
            </button>
          </Tooltip>
          <Tooltip title="Bring Forward (Cmd+])">
            <button
              onClick={handleBringForward}
              className="flex-1 px-2 py-1.5 text-sm bg-gray-100 dark:bg-gray-700 hover:bg-gray-200 dark:hover:bg-gray-600 rounded-sm transition-colors"
            >
              ↑
            </button>
          </Tooltip>
          <Tooltip title="Bring to Front (Cmd+Shift+])">
            <button
              onClick={handleBringToFront}
              className="flex-1 px-2 py-1.5 text-sm bg-gray-100 dark:bg-gray-700 hover:bg-gray-200 dark:hover:bg-gray-600 rounded-sm transition-colors"
            >
              ⇈
            </button>
          </Tooltip>
        </div>
        <div className="flex items-center justify-between text-xs text-gray-400 mt-1">
          <span>Back</span>
          <span>z: {zIndex}</span>
          <span>Front</span>
        </div>
      </PropertySection>

      <PropertySection title="Tips">
        <div className="text-xs text-gray-500 dark:text-gray-400 space-y-1">
          <p>• Drag block center to move</p>
          <p>• Drag corners/edges to resize</p>
          {blockType === 'html' ? (
            <p>• Double-click to play</p>
          ) : isSourceBlock ? null : (
            <p>• Double-click to edit content</p>
          )}
          <p>• Hold Shift for aspect ratio lock</p>
        </div>
      </PropertySection>

      {/* Content-specific properties */}
      {contentEditor && (
        <>
          <div className="border-t border-gray-200 dark:border-gray-700 my-4" />
          {contentEditor}
        </>
      )}
    </div>
  );
}
