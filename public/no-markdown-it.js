// prosemirror-markdown은 읽기에 markdown-it을 쓰지만, 이 앱은 쓰기 기능만 쓰고 읽기는 marked로 합니다.
// 그래서 markdown-it 대신 빈 모듈을 둡니다. index.html의 importmap이 이 파일을 가리킵니다.
export default () => ({});
